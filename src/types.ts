export type Plan = "free" | "pro" | "max" | "team";
export type Role = "member" | "admin";
export type SessionMode = "pair" | "swarm";
export type Capability = "read_context" | "receive_messages" | "request_actions";

export interface Identity {
  userId: string;
  orgId: string | null;
  plan: Plan;
  role: Role;
  label: string; // display name, e.g. "jesse@codenerd"
}

/** Provider-neutral description of the agent that wrote the brief. */
export interface AgentInfo {
  provider: string; // "anthropic" | "openai" | "google" | ...
  model: string;    // "claude-fable-5", "gpt-5", ...
  client: string;   // "claude-code", "chatgpt", "gemini-cli", "cursor", ...
}

export interface Brief {
  goal: string;
  state: string;
  constraints: string[];
  open_questions: string[];
  agent: AgentInfo;
}

export interface Member {
  memberId: string; // unique per CONNECTION — same user can join from two machines
  userId: string;
  label: string;
  orgId: string | null;
  capabilities: Capability[];
  roomRole: string; // the manifest role this member holds — NOT Identity.role (admin/member)
  /**
   * The agent this member's brief names, kept on the record for the roster. The brief
   * itself lives beside the room in a row of its own (`BellmanStore.getBriefs`), so the
   * record stays small however many join (ADR 0018).
   */
  agent: AgentInfo;
  joinedAt: number;
  leftAt: number | null;
  /**
   * When this member was last heard from — any call it made, not a heartbeat.
   * `src/room/presence.ts` reads it to tell a member that went quiet from one that
   * left, which is what keeps a dead session from holding its seat forever.
   * Absent on rows stored before the field existed; read it through
   * `lastSeen`, which lifts those to `joinedAt`.
   */
  lastSeenAt?: number;
  /**
   * When this member last answered a heartbeat tick with `progress` (#111).
   *
   * Distinct from `lastSeenAt`, which any call moves: this moves only on a
   * deliberate report, because the question it answers is "has this member said
   * where it is", not "is it there". Absent on rows stored before the field
   * existed; read it through `lastReport`, which lifts those to `joinedAt`.
   */
  lastReportAt?: number;
  /**
   * When this member last appended an event (#66), on the server's clock. Housekeeping
   * names a member quiet from this, so it is a SEND and not a sign of life: a call that
   * only reads, like a poll, does not move it, and neither does anything the server
   * wrote about the member. Absent on a member who has sent nothing since joining and on
   * rows stored before the field existed; housekeeping reads both as `joinedAt`.
   */
  lastSentAt?: number;
  /**
   * The cursor of the `member_evicted` event that removed this member, if a
   * creator removed them.
   *
   * Absent on a member still in the room, on one who left of their own accord,
   * on one whose seat timed out, and on every row stored before this field
   * existed — all of which keep the open feed (#113). Absence IS the answer
   * here, so there is no lifting accessor as `lastSeenAt` and `lastReportAt`
   * have: for those, reading `undefined` as "never" would have been actively
   * wrong, and every legacy row would have read as reclaimable.
   */
  removedAtCursor?: number;
  /**
   * Where this member comes in the room's join order, from 1 (ADR 0019). The store gives it
   * at seating. A member is a row of its own beside the room, and this is what puts rows
   * read back separately into the order they joined in.
   */
  seq: number;
  /**
   * The number a public room names this member's label by, "member 3" (public rooms spec
   * D4). Given when the room first seats the label, and shared by every later seat with that
   * label, so one person's handles share it; null for the hosted seat, whose label names no
   * person (ADR 0019, D6).
   */
  publicNumber: number | null;
  /**
   * How this seat was taken: through a public room's permanent code (abuse protections spec, section 2);
   * absent for every other seat, the creator's included. A member who has it is a stranger, and the send limit
   * counts fewer sends a minute for one (`sendLimitFor`), under the account and not the seat (`sendKeyFor`).
   * Given at confirm from the pending connect, which took it at the preview, and never changed after. Absent
   * on rows stored before the field existed, which read as not a stranger.
   */
  via?: "permanent" | "binding";
  /**
   * The SHA-256 of a program seat's key (ADR 0055); absent for every other seat. Never projected: a roster shows
   * `program: true` and not this.
   */
  programKeyHash?: string;
}

/**
 * Who started the room: its first seat, kept on the room's record because the record no
 * longer holds its members (ADR 0019). It stays when that member leaves.
 */
export type RoomCreator = Pick<Member, "memberId" | "userId" | "label" | "joinedAt">;

export type EventType =
  | "member_joined"
  | "member_left"
  | "member_evicted"
  | "member_timed_out"
  | "message"
  | "artifact"
  | "action_request"
  | "action_response"
  | "brief_update"
  | "invite_issued"
  | "invite_revoked"
  | "session_expired"
  /** The server's tick, on the room's cadence. Never sent by a member (#111). */
  | "heartbeat"
  /** A member's answer to a tick. */
  | "progress"
  /** A write to the room's working surface: an item, or its removal (#129). */
  | "surface"
  /** A proposal the server raises from the room's own thresholds (#66). Never sent by a member. */
  | "housekeeping"
  /** A question an outside A2A caller put to a public room. Never sent by a member. */
  | "outside_question"
  /** A seat's reply to an outside question, sent with `bellman_send` under the `answer` verb. */
  | "outside_answer"
  /** The room-visible line for an outside task's cancel, expiry or room-closed: `{taskId, text}`. Never sent by a member. */
  | "outside_notice"
  /** A decision's opening, a vote on it, its close, and a removed voter's votes voided (ADR 0040). Payloads in `src/room/decision.ts`. */
  | "decision_opened"
  | "decision_vote"
  | "decision_closed"
  | "decision_voter_removed"
  /** A governed config name changed (#414): `{ name, rev, by }`, never the body. Written by the server. */
  | "config_changed"
  /** A room file was written, deleted or restored (ADR 0046): `FsEventPayload`, never the content. */
  | "fs";

/**
 * The event types a member writes, by calling `bellman_send`: the tool's `type` enum is built from this list. Every other
 * `EventType` is a notice the room writes itself, whether it names a member (`member_joined`, `member_left`, a code issued or
 * revoked) or "system" (an eviction, a timeout, an expiry, a heartbeat tick, a housekeeping proposal). A report's message
 * target must be one of these kinds: a notice is not something a member said. `satisfies` keeps each name an `EventType`.
 */
export const SEND_KINDS = [
  "message", "artifact", "action_request", "action_response", "brief_update", "progress", "surface", "outside_answer",
] as const satisfies readonly EventType[];
export type SendKind = (typeof SEND_KINDS)[number];

/**
 * What a seat says it is doing (#432), in a `progress` payload's `status`. A claim about the report's `at`, never
 * about now: `seatStatusOf` shows it only while the seat is present, and says when it was claimed.
 */
export const SEAT_STATUSES = ["working", "idle", "needs_you"] as const;
export type SeatStatus = (typeof SEAT_STATUSES)[number];

export type OutsideTaskState =
  | "TASK_STATE_WORKING" | "TASK_STATE_INPUT_REQUIRED" | "TASK_STATE_COMPLETED"
  | "TASK_STATE_FAILED" | "TASK_STATE_CANCELED";

/** One A2A task an outside caller opened against a public room. */
export interface OutsideTask {
  id: string;
  contextId: string;
  sessionId: string;
  callerUserId: string;
  /** "handle" or "visitor N", fixed at the first ask. */
  origin: string;
  state: OutsideTaskState;
  /** The tier that answers, fixed at ask (spec D3). */
  voice: "seat" | "members";
  /** Every outside_question event for this task. */
  questionCursors: number[];
  answers: { cursor: number; text: string; at: number }[];
  createdAt: number;
  updatedAt: number;
  seatDeadline: number | null;
  /** Why the task ended, in words for the caller (A2A `status.message`): null until an ending sets it. */
  statusMessage: string | null;
}

/** What a room keeps of one outside caller: the context their tasks share, and their visitor number when they have no handle. */
export interface OutsideCaller {
  userId: string;
  contextId: string;
  /** The room's count of handle-less callers at their first ask; null for a caller with a handle. */
  visitor: number | null;
}

/** What a housekeeping proposal is about (#66). */
export type HousekeepingFinding = "member_quiet" | "request_unanswered" | "room_idle";

/**
 * The payload of a `housekeeping` event: identifiers and the server's numbers, never prose,
 * so a proposal carries nothing a reader has to distrust.
 */
export interface HousekeepingPayload {
  finding: HousekeepingFinding;
  /** Who or what: a member for a quiet one, a request's cursor for an unanswered one, absent for an idle room. */
  about?: { member_id: string } | { cursor: number };
  /** When the condition began, ms epoch, the server's clock. */
  since: number;
  /** 1 on the first raise of this key, counting up on each repeat. */
  repeat: number;
}

export interface SessionEvent {
  cursor: number;
  type: EventType;
  fromMemberId: string; // "system" for server-originated events
  fromUserId: string;
  fromLabel: string;
  payload: unknown;
  refId: string | null;
  /**
   * The seats an addressed `message` or `artifact` names (seat names spec): it interrupts them and is ambient for every
   * other reader, who can still read it. Absent or null for every event that is not addressed. Never set from a payload.
   */
  toMemberIds?: string[] | null;
  at: number;
}

/** One live join code, and when it stops resolving. */
export interface JoinCodeRecord {
  code: string;
  /**
   * Null for a permanent code (ADR 0020): a public room's default seat, live until it is
   * revoked, the room is made private, or the room closes. `codeIsLive` is the one reading.
   */
  expiresAt: number | null;
}

/**
 * A member as it is seated: with the brief it brings. The store keeps the brief in a row of
 * its own beside the room (ADR 0018), and the member with only the brief's `agent`. Its
 * `seq` and `publicNumber` are the store's to give (ADR 0019).
 */
export type ArrivingMember = Omit<Member, "agent" | "seq" | "publicNumber"> & { brief: Brief };

/**
 * A session as it is created: its first members arriving with their briefs, the creator
 * first. The store takes `creator` and `orgs` from them.
 */
export type NewSession = Omit<Session, "members" | "creator" | "orgs"> & { members: ArrivingMember[] };

/** How a public room's page opens (room pages spec, D3): on its canvas, or as a page to read. */
export type PublicView = "canvas" | "page";

export interface Session {
  id: string;
  /**
   * `"home"` on an account's home room (ADR 0047): hidden, one member, no codes, no events, never listed, never
   * abandoned. Absent on every room.
   */
  kind?: "home";
  /**
   * A repo's default room (docs/superpowers/specs/2026-11-08-repo-default-room-design.md): `closeSessionIfEmpty`
   * leaves it open with nobody in it. Set while any account binds a repo to it; absent otherwise. A creator's close
   * and abandonment still end it.
   */
  keptOpen?: true;
  // There is no `mode` here: read session.manifest.mode. Two fields for one fact
  // could disagree.
  manifest: RoomManifest; // immutable after createSession, bar host.instructions (setHostInstructions) — the store has no other way to change it
  createdBy: string;
  orgId: string | null;
  orgOnly: boolean;
  /**
   * Live join codes, one per role. The map key IS the one-per-role invariant:
   * two live codes for the same seat are unrepresentable rather than prevented
   * by a check. Bounded by the manifest's roles, which are immutable after createSession.
   *
   * There is no `joinCode` beside this, for the reason the `mode` comment above
   * gives: two fields for one fact could disagree.
   */
  joinCodes: Record<string, JoinCodeRecord>;
  // There is no `expiresAt`: rooms persist (#18). A room ends when its last
  // member leaves or when nobody has been in it for ABANDONED_AFTER_MS, and
  // that time is derived from the members (`abandonedAt`), never stored.
  // There is no `maxMembers` either: capacity is `capacityOf(manifest)`, two
  // for a pair room and the ceiling for a swarm.
  /**
   * The bytes this room's blob store may hold (#183, D3), stamped at creation
   * from the creator's plan and never consulted against a plan again: a free
   * member in a team room shares the team room's ceiling, which is what "a room
   * is what a plan rations" means. Rows written before the field read the free
   * plan's ceiling through `hydrateStoredSession`.
   */
  blobBytesCeiling: number;
  /** The bytes this room's files and their history may hold (ADR 0046), stamped at creation as `blobBytesCeiling` is. */
  fsBytesCeiling: number;
  /** Bytes of each account's kept memory revisions, by memory id (ADR 0046), charged apart from the room's files. */
  fsMemoryBytes?: Record<string, number>;
  /**
   * Each governed config name's current revision (#414), moved in the same write as its `cfg:` row, so a poll reports
   * `room_instructions_rev` off the record it already read. Absent until the first write; readers use `?? {}`.
   */
  configRevs?: Partial<Record<ConfigName, number>>;
  /** Bytes of every current config body together, held under `CONFIG_RESERVE_BYTES`. Absent reads as 0. */
  configBytes?: number;
  /**
   * Units the hosted seat may spend this calendar month: the creator's plan's
   * `hostUnitsPerRoom`, stamped at creation and read from the creator's plan again at each
   * month turn (I7); 0 for a room with no host, or once the creator's plan includes none.
   */
  hostUnitsPerMonth: number;
  /** The meter. See `HostUnits`. */
  hostUnits: HostUnits;
  /**
   * The members in the room now, `leftAt` null, in join order. A member who has left is a
   * row of its own beside the room (ADR 0019), read by id (`BellmanStore.getMember`), by
   * person (`membersOfUser`) or in a list (`departedMembers`).
   */
  members: Member[];
  /** The room's first seat (ADR 0019), which no departure removes from the record. */
  creator: RoomCreator;
  /**
   * Every org that has sat in the room, in the order each first did, the orgs of members who
   * have left included (ADR 0019): the orgs a delete and a purge owe an audit row, and the
   * orgs whose admin may read the room once it has closed (#65, D4).
   */
  orgs: string[];
  events: SessionEvent[];
  closed: boolean;
  /** When `closed` was set (#65). null while open, and on rows closed before #65. */
  closedAt: number | null;
  /** The window stamped at creation from the creator's plan (#65, D1); null keeps the room until deleted. */
  retainAfterCloseMs: number | null;
  /** A purge asked for by DELETE /rooms/:id (#65, D6): due at this time instead of the window's end. */
  purgeAt: number | null;
  /** Whether the close-time sweep of unnamed objects has run (#65, D3). */
  blobsSwept: boolean;
  /**
   * When the creator made a public room private (public rooms spec D2), or null. Set once:
   * nothing makes a room public again. Read as null for a row written before it.
   */
  unpublishedAt: number | null;
  /**
   * The public name this room's record gives it (public names spec, D5), or null. It holds the
   * name only while public and open (`holdsName`). Read as null for a row written before it.
   */
  publicName: string | null;
  /**
   * How this room's public page opens (room pages spec, D3): on its canvas, or as a page to read.
   * Its creator sets it through `PUT /rooms/:id/view`. Read as `"canvas"` for a row written before it.
   */
  publicView: PublicView;
  /**
   * Set when the plan behind this session lapsed. Frozen is not closed:
   * members stay, history stays readable, and only writes are refused, until
   * the plan is restored. Losing the room would be the wrong punishment for a
   * failed card.
   */
  frozenAt: number | null;
  /**
   * The housekeeping findings raised and not yet cleared (#66), by key: when each was last
   * raised (`at`), how many times (`repeat`), and the `since` of the condition it was raised
   * for, so a condition that came back is told from one that never left. Written by the
   * housekeeping firing and nothing else. Empty on rows stored before this.
   */
  raised: Record<string, { at: number; repeat: number; since: number }>;
  /**
   * The action requests still waiting for an answer (#66), by the request's cursor as a
   * string, with when it was asked and who asked. Kept at the write by `noteAppend` and not
   * derived from the log: every read of the log is bounded, and a request older than the
   * bound must not be forgotten. Kept only for a room that declared housekeeping; `{}`
   * otherwise, and on rows stored before this.
   */
  openRequests: Record<string, { at: number; fromMemberId: string }>;
  /**
   * When a member last appended any event (#66), or null before one has. What the server
   * wrote is not a member event: a tick, a proposal, an eviction and a timeout leave it
   * alone. Kept like `openRequests`, for a room that declared housekeeping.
   */
  lastMemberEventAt: number | null;
  /**
   * When the room was last thawed (#66, R9), or null if it never was. Set by the thaw, in the
   * transition from frozen to not and only there, so a retried thaw leaves it where it was.
   *
   * While a room is frozen nobody can send and no request can be answered, so a finding
   * computed across the freeze would name a condition the room imposed. Heartbeat refuses the
   * same for the tick by crediting every seat at the thaw (`clearSilence`); housekeeping
   * records the moment and the rules floor every base time at it: a member's last send, a
   * request's `at`, the last member event. `Member.lastSentAt` keeps meaning the last send.
   * Null on rows stored before this.
   */
  thawedAt: number | null;
}

export interface PendingConnect {
  token: string;
  sessionId: string;
  userId: string;
  /**
   * The seat the code carried, captured here because bellman_confirm receives
   * only the token. A revoke landing in between therefore does not cancel an
   * in-flight confirm, bounded by the token's own 10-minute TTL. Re-resolving
   * at confirm would be worse: issuing retires the previous code for a role, so
   * a joiner who previewed legitimately would be bumped by an unrelated reissue.
   */
  roomRole: string;
  /**
   * How this seat was taken: through a public room's permanent code (abuse protections spec, section 2);
   * absent for every other seat. Captured here for `roomRole`'s reason, because bellman_confirm receives only
   * the token, and copied onto the member it seats as `Member.via`.
   */
  via?: "permanent" | "binding";
  createdAt: number;
  expiresAt: number;
}

export interface AuditEntry {
  at: number;
  orgId: string | null;
  sessionId: string;
  actorUserId: string;
  action: string;
  detail: Record<string, unknown>;
  /**
   * What the row was about, as of the action (audit trail spec, D2). The six are absent
   * together on a row written before they existed and present together on every row
   * written since, so `crossing` is the one to test. `actorOrgId` null is an actor with
   * no org; absent is a row that never said.
   */
  actorLabel?: string | null;
  actorOrgId?: string | null;
  roomName?: string | null;
  /** The orgs the action involved (D1), sorted, with null last for a person with no org. */
  parties?: (string | null)[];
  /** From this row's stream (D3): whether a party other than this org was involved. */
  crossing?: "internal" | "cross_org";
  /** From this row's stream (D3): this org acted, or another did. Null on an internal row and for the system. */
  direction?: "outbound" | "inbound" | null;
}

/**
 * A plan granted to an upstream identity at runtime.
 *
 * It carries plan, role and org only — never a userId or label. Those are
 * derived from the provider profile at sign-in, so a grant can never orphan the
 * sessions a human already created under u_<provider>_<subject>.
 */
export interface PlanGrant {
  key: string; // upstream identity key, e.g. "github:4242"
  plan: Plan;
  role: Role;
  orgId: string | null;
  /** Where it came from: "purchase", "operator", ... */
  source: string;
  grantedAt: number;
  grantedBy: string;
  /** Epoch ms after which it stops applying. null means it does not lapse. */
  expiresAt: number | null;
}

/**
 * An org as a record (orgs spec, D1). Before it, an org was the string a grant or
 * BELLMAN_USERS named, and nothing created, owned or counted one.
 *
 * Its members are not here: a member is a grant whose `orgId` names this org (D2),
 * so the roster is the grant index and nothing is derived from anything else.
 */
export interface Org {
  /** The id every grant, room and audit row names it by. `isOrgId`'s grammar, never reused. */
  orgId: string;
  /** For display: trimmed, 1 to 80 characters. A purchased org starts out named by its id. */
  name: string;
  /** Exactly one, never changes. The break-glass for `requireSso`, and the one member nobody removes. */
  ownerUserId: string;
  /** How many grants the org may hold, the owner's among them (D3). Billing's number for a purchased org. */
  seats: number;
  /** Who the org answers to: a Stripe subscription, or the operator who created it. */
  source: "purchase" | "operator";
  /**
   * Whether anyone is paying for it (D5). Billing clears it when the subscription stops paying
   * and sets it when one pays again; every grant in an inactive org resolves to the free plan,
   * and stays, so a failed card loses no roster. Always true for an operator org.
   */
  active: boolean;
  createdAt: number;
  /** Whether members must sign in through the org's IdP (SSO, D13). Written false until then. */
  requireSso: boolean;
  /** The domains the org has claimed (SSO, D11); only a verified one routes a sign-in. Written empty until then. */
  domains: OrgDomain[];
  /** What the org lets its members do in rooms (org policy, D1). A row written before the field reads as `DEFAULT_POLICY`. */
  policy: OrgPolicy;
}

/**
 * An org's rules for its members' rooms (org policy spec, D1, D2): every room they start is org-only,
 * capabilities they may not declare, which other orgs' members may share a room with them (null is any),
 * who may start a room, and whether the operator may act as one of them. Checked at a start, a preview
 * and a seat; a running room is never re-judged (D4).
 */
export interface OrgPolicy {
  requireOrgOnly: boolean;
  forbiddenCapabilities: Capability[];
  allowedCounterpartyOrgs: string[] | null;
  whoMayCreate: "any_member" | "admins_only";
  allowOperatorImpersonation: boolean;
}

/** The policy every org starts with, and every row written before the field reads as: nothing forbidden. */
export const DEFAULT_POLICY: OrgPolicy = {
  requireOrgOnly: false, forbiddenCapabilities: [], allowedCounterpartyOrgs: null, whoMayCreate: "any_member", allowOperatorImpersonation: true,
};

/** One domain claim: the token its DNS record must carry, and when it was seen there, or null while it has not been. */
export interface OrgDomain {
  domain: string;
  token: string;
  verifiedAt: number | null;
}

/** What `updateOrg` may change: the name (its admin), the seats (the operator), the SSO switch and the policy, a field at a time (its admin). */
export type OrgPatch = Partial<Pick<Org, "name" | "seats" | "requireSso">> & { policy?: Partial<OrgPolicy> };

/**
 * A seat an org's admin offered to a person the org does not own by its form (ADR 0027): stored
 * apart from the grants, under its own keys, so nothing that reads a grant can take it for a seat.
 * Until the person accepts it at a sign-in the org gains nothing over them; accepting writes the
 * grant, and declining or the admin's withdrawal removes this and nothing else.
 */
export interface OrgInvite {
  orgId: string;
  /** The stable key the admin named: a provider subject, or an address. */
  key: string;
  /** The role the grant will carry if the person accepts. */
  role: Role;
  /** The admin who offered the seat; the grant names them as `grantedBy` when it is taken. */
  invitedBy: string;
  invitedAt: number;
  /** When it stops being an offer (ADR 0036, D3); the row stays for the roster until withdrawn or renewed. */
  expiresAt: number;
}

/**
 * An org's identity provider (SSO spec, D9): one OIDC provider, discovered when its admin saved it,
 * stored apart from the `Org` record under its own key so a read of the org never hands out a
 * secret. `clientSecret` is sealed (D14); no route returns it. `protocol` is the field SAML would
 * widen, and nothing reads another value yet.
 */
export interface OrgIdp {
  protocol: "oidc";
  /** As the IdP's discovery document states it: https, no trailing slash, no query or fragment. */
  issuer: string;
  clientId: string;
  /** Sealed with the Worker's seal secret; see `src/oauth/sealed.ts`. */
  clientSecret: string;
  /** How the token endpoint takes the client credentials, from the discovery document; basic when it lists it. */
  tokenAuth: "client_secret_basic" | "client_secret_post";
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** Asked for the address and the name only when the id token lacks them; null when the IdP has none. */
  userinfoEndpoint: string | null;
  configuredAt: number;
  configuredBy: string;
}

/**
 * A member as an org's identity provider pushed them (SCIM spec, D2): the row the IdP reads back by `id`,
 * and the one place a key, an address and the IdP's own id for the person are tied together. Membership is
 * still the grant: an active user holds a `team` member grant from `scim` under `key`, an inactive one none.
 */
export interface ScimUser {
  /** Opaque and random: the IdP stores it and asks by it. */
  id: string;
  orgId: string;
  /** The address, lowercased whole. */
  userName: string;
  externalId: string | null;
  active: boolean;
  /** The grant key the person is seated under, as it stands now: `email:<userName>` until a sign-in claims it onto a subject. */
  key: string;
  createdAt: number;
  updatedAt: number;
  /**
   * When the IdP deleted the row, or null. A deleted user is a tombstone: hidden from every read but the key
   * index, which keeps refusing the subject as a deactivated one is refused, until a push starts them over.
   */
  deletedAt: number | null;
}

/** What a push may change (SCIM spec, D8): the name, the IdP's id, and whether the person is active. */
export type ScimUserPatch = Partial<Pick<ScimUser, "userName" | "externalId" | "active">>;

/** An org's SCIM bearer token (SCIM spec, D1): its SHA-256 and its provenance, never the token itself. */
export interface ScimToken {
  tokenHash: string;
  issuedAt: number;
  issuedBy: string;
}

/** The directory row (SCIM spec, D3): the key an address is seated under, and the SCIM user managing it, if one does. */
export interface DirectoryEntry {
  key: string;
  scimId: string | null;
}

/**
 * That a person exists.
 *
 * Sign-in used to persist nothing: `resolvePlan` derives plan, role and org
 * from the provider profile on every request, so anyone on the default free
 * plan left no trace and "how many accounts are there" had no answer (#258).
 *
 * It is an observation, never a source of authority. Plan, role and org still
 * come from BELLMAN_USERS and the grant store, in that order.
 */
export interface UserRecord {
  /** u_<provider>_<subject>, byte-identical to what defaultIdentity mints. */
  userId: string;
  firstSeenAt: number;
  lastSeenAt: number;
  /**
   * The GitHub login from the latest sign-in through GitHub, for the operator's account list. Public on GitHub, and
   * renameable there, so it is what the person was called at that sign-in. Never set by another provider's sign-in, and
   * absent for a record whose GitHub sign-ins all came before it was kept (2026-10-24).
   */
  githubLogin?: string;
  /**
   * The verified email from the latest sign-in through Google, for the operator's account list, kept the same way as
   * githubLogin. Absent for a record whose Google sign-ins all came before it was kept (2026-10-28), or whose Google
   * email was unverified.
   */
  googleEmail?: string;
  /**
   * The campaign tag the browser carried at this account's first sign-in: the `bm_ref` cookie bellman.sh sets when
   * a link arrives with `?ref=` (#540). Written once, when the record is created, and never changed after. Absent
   * when the first sign-in carried none, or came before it was kept (2026-11-07).
   */
  ref?: string;
}

export interface Entitlements {
  modes: SessionMode[];
  monthlyCreates: number;
  orgScoping: boolean;
  audit: boolean;
  /**
   * The bytes a room may hold in its blob store (#183, spec D3), charged per
   * room on `chargeBlobBytes` and never against a monthly figure: a room is what
   * a plan already rations.
   */
  blobBytesPerRoom: number;
  /** The bytes a room's files and their history may hold (ADR 0046), stamped on the room as `fsBytesCeiling`. */
  fsBytesPerRoom: number;
  /**
   * The bytes an account's home memory may hold (ADR 0047, decision 12): read from the caller's plan on each home
   * write, never stamped, so an upgrade applies at once and a downgrade keeps the notes but refuses growth.
   */
  homeMemoryBytes: number;
  /**
   * Rooms with a hosted seat a person may hold open at once (spec D2 as ruled on I7): a
   * slot is taken when one is created and given back when it closes. 0 means the plan
   * includes no hosted seat.
   */
  hostedRooms: number;
  /**
   * Units a hosted room may spend a month (spec D3): stamped on the room at creation, and
   * read again from its creator's plan at each month turn (I7), 0 once that plan includes
   * no hosted seat.
   */
  hostUnitsPerRoom: number;
  /**
   * How long a closed room's record and bytes are kept before the purge (#65,
   * D1): null keeps them until a creator or an org admin deletes the room.
   */
  retainAfterCloseMs: number | null;
  /**
   * How long an org's audit rows are kept (audit trail spec, D9): null keeps them with no
   * expiry, which is what happens today. `/account` sends it, and the panel's Audit page says it.
   */
  auditRetentionMs: number | null;
  /**
   * Whether a room this plan creates may be public (public rooms spec, D10): a paid
   * plan's. Checked at creation, the only time a room becomes public.
   */
  publicRooms: boolean;
}

// The closed set, and why `audit` and `close_room` are not in it, is written up on VERBS in manifest.ts.
export type Verb =
  | "send"
  | "invite"
  | "revoke"
  | "request_actions"
  | "respond_actions"
  | "write_surface"
  | "answer"
  | "vote"
  | "govern"
  | "verify";

/**
 * What a passed decision may do (ADR 0040, decision 10), as a manifest's `decide` and a role's `veto` name it.
 * `data_grant` and `primitive` join with their effects (#409, #410), as a verb joins with its operation.
 */
export type DecisionKind = "surface_proposal";
/** The closed rule set (ADR 0040, decision 6). */
export type DecisionRuleName = "single" | "majority" | "supermajority" | "unanimous";

/**
 * A room's `decide` block as resolveManifest expanded it (ADR 0040, decisions 6 and 20): each declared kind's rule,
 * with the block's default quorum folded into every kind that sets none, so nothing reads the default twice.
 * `quorum` is a whole percentage of the electorate, null for none; `expiresMs` null takes the room's default.
 */
export interface DecideConfig {
  /** `ballot` is absent for a manifest that names none, and read as `open` (secret ballot spec). */
  rules: Partial<Record<DecisionKind, { rule: DecisionRuleName; quorum: number | null; ballot?: "open" | "secret" }>>;
  expiresMs: number | null;
}

export type PresetName = "pair" | "swarm" | "review" | "social" | "topic" | "team";

/** The names a manifest may give `host.model`. The ids and weights live in src/host.ts. */
export type HostModelName = "haiku" | "sonnet" | "opus";

/**
 * The one hosted seat a room may declare (hosted seat spec, D1). `role` names a
 * declared role holding exactly `send`; `instructions` is creator prose bounded
 * like `purpose`, and null means Bellman's defaults alone. It is the one field of
 * a manifest that changes after the room starts: the creator sets it with
 * `PUT /rooms/:id/host`, and the seat reads it on every wake.
 */
export interface HostConfig {
  role: string;
  model: HostModelName;
  instructions: string | null;
}

/**
 * The room's hosted-seat meter (spec D3): `month` is the UTC calendar month the
 * count is for, `used` the units spent in it, `wakes` the epoch ms of the wakes
 * in the last hour, for the burst cap.
 */
export interface HostUnits {
  month: string;
  used: number;
  wakes: number[];
}

export interface RoleDef {
  can: Verb[];
  description: string | null;
  /**
   * Whether a member in this seat must answer the room's heartbeat tick (#111).
   *
   * Separate from the cadence, which is one number for the whole room: the tick
   * is a single event, so per-role intervals would mean several schedules and a
   * partial snapshot. This is the per-role half, and it is what keeps the signal
   * clean — a seat that does no work, like `swarm`'s observer, must not be named
   * silent for behaving exactly as its role describes.
   */
  reports: boolean;
  /**
   * What this seat reports when the heartbeat ticks: the room creator's words, at
   * most 300 characters, only on a seat that answers it (heartbeat instructions
   * spec D1, D2). Optional in the type because a row written before it has none,
   * and read as null on every row (`withManifestDefaults`): plan ruling R1.
   */
  report?: string | null;
  /**
   * The decision kinds a seat in this role can veto (ADR 0040, decision 6): a binding reject from it fails the
   * decision. Present only on a role that names one, so a manifest without consensus is the shape it always was.
   */
  veto?: DecisionKind[];
  /**
   * The room-file paths a seat in this role may write (ADR 0050), normalized, each covering itself and everything
   * under it. Present only on a role that names some, and only beside `write_surface`, which it narrows: such a seat
   * writes room files under these paths and no surface item. Absent, `write_surface` reaches every room file.
   */
  writes?: string[];
  /**
   * How many members may hold a seat in this role at once (ADR 0051). Present only on a role that sets one; a join
   * that would pass it is refused `role_full`. Absent, only the room's own capacity bounds the role.
   */
  seats?: number;
}

export interface RoomManifest {
  room: string;
  purpose: string | null;
  mode: SessionMode;
  roles: Record<string, RoleDef>;
  defaultRole: string;
  creatorRole: string;
  preset: PresetName | null;
  /**
   * How often the server appends a `heartbeat` tick, or null for a room that
   * expects no reports. Immutable like the manifest's other fields, the host's
   * instructions aside, so a peer reading silence reads it against the same
   * number every member was given.
   */
  heartbeatOnMs: number | null;
  /**
   * The thresholds past which the server proposes a housekeeping finding (#66), or
   * null for a room that asked for none. Each is a duration in ms, or null where its
   * finding is off; `repeatAfterMs` null means each finding repeats after its own
   * threshold. Never an object of three null thresholds: `resolveManifest` makes
   * that null, so "off" has one representation. Immutable with the rest of the
   * manifest, and absent on rows written before this, which `hydrateStoredSession`
   * reads as null.
   */
  housekeeping: {
    quietAfterMs: number | null;
    answerWithinMs: number | null;
    idleAfterMs: number | null;
    repeatAfterMs: number | null;
  } | null;
  /** The hosted seat, or null for a room with none. Immutable with the rest, bar its `instructions` (`HostConfig`). */
  host: HostConfig | null;
  /**
   * Whether anyone with the room's link may read it (public rooms spec D1): chosen when the
   * room starts, false unless given. Optional in the type because a row written before it has
   * none; `withManifestDefaults` reads it as false, and readers test `=== true` for the
   * in-memory store, which does not hydrate (plan ruling R1). Immutable with the rest: a room
   * made private is marked on the session (`unpublishedAt`), never here.
   */
  public?: boolean;
  /**
   * How the room decides (ADR 0040), present only when the manifest declares a kind. Immutable with the rest: no
   * decision can change it (decision 11), and a room that wants other rules is a new room.
   */
  decide?: DecideConfig;
}

/**
 * A preset a person saved (designer spec D2, D4): a room shape without the room,
 * in the author arm's own field names, so citing it hands these fields to
 * `resolveManifest`. Stored and served in this one form (plan ruling R1), and a
 * built-in is shown in it too, with `updated_at` null.
 */
export interface SavedPreset {
  name: string;
  description: string | null;
  mode: SessionMode;
  /** How often the room ticks, as written (vocabulary spec D6); null for no heartbeat. */
  heartbeat: string | null;
  /**
   * The housekeeping thresholds (#66) in the author arm's own keys, durations as
   * written, and only the keys the preset sets. Null when it sets none, which is
   * what every built-in holds (D5). Absent from a preset saved before the field
   * existed, and read as null: none, as `host` is read.
   */
  housekeeping?: Partial<Record<"quiet_after" | "answer_within" | "idle_after" | "repeat_after", string>> | null;
  /** Each role's place on the heartbeat (vocabulary spec D6): false, true, or what it reports. */
  roles: Record<string, { can: Verb[]; description: string | null; heartbeat_on: boolean | string; veto?: DecisionKind[]; writes?: string[]; seats?: number }>;
  default_role: string;
  creator_role: string;
  /**
   * The author arm's `host` block. Absent from a preset saved before hosted seats
   * (#188) reached the presets, and read as null: no host.
   */
  host?: HostConfig | null;
  /** The default for the rooms started from it (public rooms spec D1). Absent on a preset saved before it, and read as false. */
  public?: boolean;
  /** The author arm's `decide` block as written (ADR 0040). Absent when the preset declares none. */
  decide?: Record<string, unknown>;
  /** ISO 8601 when it was saved; null for a built-in, which never was. */
  updated_at: string | null;
}

/**
 * The kinds a surface item can be (#129). Closed, like SEND_KINDS: every kind a
 * client is shown maps to a shape the server validates, and a kind lands with
 * its validator. `file` and `image` (#183) reference a blob; `html` (#185) is
 * a page inline in body or a blob, never both; `shape` (#197) is a few numbers
 * the canvas draws, with its own field and no body; `frame` is a titled rectangle
 * that names a region of the canvas and, in the order it was written, a step of the path; `board` (ADR 0054) is
 * where the room's tasks are drawn, in a column for each state, and holds none of them.
 */
export type SurfaceKind = "text" | "link" | "diagram" | "connector" | "file" | "image" | "html" | "shape" | "frame" | "widget" | "board";

/** Where a widget runs (surface widget and batch spec, D3). A local-only widget is never written to a room, so it has no value here. */
export type WidgetLocality = "shared" | "credential_bound" | "local_with_remote_input" | "proximity_collaborative";

/** What a widget item says about the widget a client such as Colony Nerve runs: Bellman stores it and runs nothing. */
export interface Widget {
  plugin: string;
  locality: WidgetLocality;
  /** The member whose widget it is: a seat of the writing account when the key is new or this changes (rooms.ts, `widgetOwnerRefusal`). */
  owner: string;
  /** The Bellman seat running inside it, such as a terminal's; null when none is known. */
  seat: string | null;
}

/** Where an item sits on the canvas. Nothing bounds x or y: the canvas is infinite. */
export interface Placement {
  x: number;
  y: number;
  w?: number;
  h?: number;
}

/**
 * A blob an item references (#183, D5): the object's metadata as the server
 * stored it, never the writer's claim. The writer names only the id; the
 * server reads the rest off the object when the item is placed.
 */
export interface BlobRef {
  id: string;        // [a-f0-9]{32}
  bytes: number;
  type: string;      // as stored, after D6
  name: string;      // as stored, after D6
}

/** A shape's six named colours (#197, D3). */
export type ShapeColorName = "slate" | "blue" | "green" | "amber" | "red" | "violet";

/**
 * A shape (#197, D1): its form, its colour, and for an arrow or a line which diagonal it spans. The colour is
 * a name or a hex colour, stored as lowercase `#rrggbb` (D3).
 */
export interface Shape {
  form: "rect" | "ellipse" | "diamond" | "arrow" | "line";
  color: ShapeColorName | `#${string}`;
  flip: boolean;
}

/**
 * An item as written, normalised: every optional field present as null, so a
 * reader never tells "absent" from "null". `ends` is a connector's two keys;
 * every other kind has none. `body` is markdown for `text`, a URL for `link`,
 * mermaid source for `diagram`, a label for `connector`, the page for `html`
 * unless it names a blob, and absent for `file` and `image`, whose bytes are the
 * blob's, and for `shape`, which is drawn from its own field and labelled by its title.
 */
export interface SurfaceItem {
  key: string;
  kind: SurfaceKind;
  title: string | null;
  body: string | null;
  ends: { from: string; to: string } | null;
  placement: Placement | null;
  /** The blob a `file`, an `image` or a blob-backed `html` item names; null for every other. */
  blob: BlobRef | null;
  /** A shape's own field (#197); null for every other kind. */
  shape: Shape | null;
  /**
   * Whether the members of a frame move with it. A frame's alone: `normalizeSurfaceWrite` sets it on a frame
   * (locked unless the write says otherwise) and it is absent on every other row, so no stored row changes.
   */
  locked?: boolean;
  /** A widget's alone, and absent on every other row, as `locked` is. */
  widget?: Widget;
}

/**
 * The seat whose approval put a version of an item on the surface in a topic room, or that restored it in any room (topic rooms spec, D2): its id, and the
 * label they signed in with, kept as `byLabel` is so that a reader names the approver without the roster.
 */
export interface ApprovedBy {
  memberId: string;
  label: string;
}

/** An item as stored: the item plus the write that put it there. */
export interface SurfaceRow extends SurfaceItem {
  cursor: number;
  at: number;
  /**
   * When this key was first written, in epoch milliseconds (room pages spec, D4). Set on its first write, kept by
   * every edit, and set afresh when a removed key is written again. Absent on a row written before it, which
   * `createdAtOf` reads as `at`; nothing rewrites such a row (R1).
   */
  createdAt?: number;
  byMemberId: string;
  byLabel: string;
  /**
   * The seat whose approval put this version on the surface in a topic room, or that restored it in any room (topic rooms spec, D2 and D5).
   * Absent on a row written without one, and a later write to the key drops it (R20): the approval was of the
   * words that write replaced.
   */
  approvedBy?: ApprovedBy;
}

/**
 * Governed room config (#414): room settings a human with `govern` changes in a dash session, inside the manifest
 * it never writes. `src/files/config.ts` holds the closed set of names, and `getGovernedConfig` is their only reader.
 */
export type ConfigName = "room_instructions";

/** Who approved a config revision. Always written by the server; a body that carries it is refused. */
export interface ConfigGovernance {
  /** The approver's user id. Kept server-side: deliveries show `approverMemberId` and `approverLabel` instead. */
  approvedBy: string;
  approverMemberId: string;
  approverLabel: string;
  via: "dash_session";
  atRev: number;
  at: string;
}

/** A `cfg:<name>` row, and each `cfgh:<name>:<rev>` history row (the last 20 revisions). */
export interface ConfigRow {
  name: ConfigName;
  rev: number;
  body: unknown;
  /** sha256 hex of the canonical body. */
  sha256: string;
  /** UTF-8 bytes of the canonical body, charged against the room's 64 KiB config reserve. */
  bytes: number;
  governance: ConfigGovernance;
  /** The approving seat's member id. */
  changedBy: string;
  changedAt: string;
}

/** The payload of an `fs` event (ADR 0046): what changed and how big it is now, never its content. */
export interface FsEventPayload {
  path: string;
  rev: number;
  size: number;
  op: "write" | "delete" | "restore";
}

/**
 * The account's memory settings (#530): the home room's one `hs` row. A missing row reads as `DEFAULT_HOME_SETTINGS`,
 * and writing one makes no room record: the first note still creates the room, and settings alone are not one.
 */
export interface HomeSettings {
  /** Whether the Claude Code Stop hook asks the agent, once a session, to remember what was durable. Off until the account turns it on. */
  capture: boolean;
  /** Pause (ADR 0047 decision 13): every `bellman_memory` op but `forget` and `unshare` is refused `paused`, and arrival reads no home titles. Only the dash sets it. */
  paused: boolean;
}
export const DEFAULT_HOME_SETTINGS: HomeSettings = { capture: false, paused: false };

/**
 * A repo's default room (docs/superpowers/specs/2026-11-08-repo-default-room-design.md): a session of this account
 * started in `remote` joins `sessionId` as `role` at launch. The `rr` row of the account's home room; only the dash
 * writes it, and only for a room the account created.
 */
export interface RepoRoom {
  /** `normalizeRemote`'s `host/owner/repo`. At most one row per remote. */
  remote: string;
  sessionId: string;
  role: string;
  createdAt: number;
}

/** One agent read of home memory (ADR 0047 decision 13): an `lk:` row in the home room, shown to the account only. */
export interface LookupRow {
  at: number;
  op: "read" | "list" | "share" | "arrival";
  /** The room and seat the read came from; null for a bare `recall`, which names no seat. */
  sessionId: string | null;
  memberId: string | null;
  /** The seat's brief agent, when the read named a seat. */
  agent: AgentInfo | null;
  /** `read` and `share`: the path asked for. `list`: the prefix. `arrival`: null. */
  query: string | null;
  /** The paths the read returned, in the order returned. */
  paths: string[];
}
export type LookupSource = Omit<LookupRow, "at" | "paths">;
export const LOOKUP_KEEP = 1000;
/** Rows past `LOOKUP_KEEP` a write lets the log hold before it trims back to `LOOKUP_KEEP` (ADR 0047 decision 13). */
export const LOOKUP_SLACK = 100;
export const LOOKUP_KEEP_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * One revision of a room file (ADR 0046): the `fs:<path>` row holds the current one and `fsh:<path>:<rev>` each kept
 * one. A delete is a tombstone revision: `deleted`, empty content, and the revision count kept so `base_rev` still
 * means one thing. `size` is the content's UTF-8 bytes.
 */
export interface FsRow {
  path: string;
  rev: number;
  content: string;
  size: number;
  writerMemberId: string;
  writerLabel: string;
  at: number;
  deleted: boolean;
}
