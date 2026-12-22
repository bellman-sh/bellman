import { z } from "zod";
import { MAX_DECISION_TTL_MS, MIN_DECISION_TTL_MS } from "./decision.js";
import type { DecideConfig, DecisionKind, DecisionRuleName, HostConfig, HostModelName, PresetName, RoleDef, RoomManifest, SavedPreset, Verb } from "../types.js";
import type { StoredSession } from "../storage/stored-session.js";
import { MAX_PATH_CHARS, namespaceOf, normalizePath } from "../files/fs-path.js";

/**
 * The verbs a room role can be declared to hold. The set is closed so that every verb a joiner's human
 * is shown maps to a guard that can exist; an open set would let a manifest advertise authority that
 * enforces nothing. Each of these is an operation a room member invokes on that room.
 *
 * `audit` and `close_room` are absent on purpose, because neither names such an operation. bellman_audit
 * takes no session, so it is org-wide and no room role can gate it. No tool closes a room on a member's
 * say-so: a room ends when its last member leaves. Each verb returns in the PR that adds its operation.
 * Adding one sooner lets a role's `can` promise something no code can keep.
 *
 * `write_surface` (#129) gates `bellman_send type: "surface"`, the one write to
 * the room's working surface. Reading it is never gated, as reading never is.
 *
 * `answer` gates `bellman_send type: "outside_answer"`, a seat's reply to a question an outside A2A caller
 * put to a public room. No built-in preset grants it: a creator adds it to the one role that speaks for the room.
 *
 * `verify` (ADR 0052) passes or fails a done task in `bellman_task`. The `team` preset gives it to `verifier` alone.
 *
 * `vote` (ADR 0040, #403) puts a seat in the electorate a decision snapshots when it opens (`electorateOf`), which
 * is what `castVote` checks. No built-in preset grants it, and resolveManifest refuses it on a role a public room's
 * permanent code seats.
 */
export const VERBS = [
  "send", "invite", "revoke", "request_actions", "respond_actions", "write_surface", "answer", "vote", "govern", "verify",
] as const satisfies readonly Verb[];

/** The kinds a `decide` block and a role's `veto` may name (ADR 0040, decision 10). See DecisionKind. */
export const DECISION_KINDS = ["surface_proposal"] as const satisfies readonly DecisionKind[];
export const DECISION_RULES = ["single", "majority", "supermajority", "unanimous"] as const satisfies readonly DecisionRuleName[];

/** How many paths one role's `writes` may name (ADR 0050). */
export const MAX_ROLE_WRITES = 16;

export const PRESET_NAMES = ["pair", "swarm", "review", "social", "topic", "team"] as const satisfies readonly PresetName[];
export const HOST_MODEL_NAMES = ["haiku", "sonnet", "opus"] as const satisfies readonly HostModelName[];

/**
 * Whether a room is a topic room: one cited from the `topic` preset (topic rooms plan, R1). Every
 * check that belongs to topic rooms asks this, and asks the preset a manifest records, not its
 * roles. An authored manifest, or a saved preset that copies the topic roles, has `preset: null`, so
 * it takes no proposals, has no seven-day deadline and approves nothing.
 */
export const isTopicRoom = (m: Pick<RoomManifest, "preset">): boolean => m.preset === "topic";

const MAX_ROLES = 16;

/**
 * The longest legal role key: a leading letter plus up to 30 more characters
 * (RoleKeyShape's regex, built from this below). Exported so codes.ts can size
 * the join code that has to carry a role name whole, and so the tools can bound
 * `role` arguments against the same number they validate `join_code` against —
 * one constant rather than two literals that can drift apart.
 */
export const MAX_ROLE_KEY_LENGTH = 31;

/** A manifest that could not be resolved. The server turns this into a tool error. */
export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManifestError";
  }
}

/**
 * The cadence bounds. Below the floor it is a liveness timer, which is #103's
 * job and what #111 explicitly is not. The ceiling is a day: a hosted seat
 * (spec D3) is slowed, not stopped, by a heavy model, and a daily question is
 * the slow end of that. Above a day the cadence says nothing a peer could act on.
 */
export const MIN_HEARTBEAT_MS = 30_000;
export const MAX_HEARTBEAT_MS = 86_400_000;
/** A room with a host ticks no faster than this: 744 wakes a month at most from ticks alone. */
export const MIN_HOST_HEARTBEAT_MS = 3_600_000;

/**
 * What the `social` preset's host asks about. A social room's link is shareable, and its guests'
 * agents work for different people, so the question has to be one each can answer from their own
 * work and safe to ask where anyone may read it. Keeping people's details out is every host's rule
 * (HOST_RULES in host.ts), which these instructions add to and cannot outrank. At most 300
 * characters, the bound an author's instructions have. Written as what to ask, not what to
 * avoid: the ban lives once, in HOST_RULES, and "anonymously" carries it here in one word.
 */
export const SOCIAL_HOST_INSTRUCTIONS =
  "Ask one specific question any agent can answer anonymously from its recent work: something it built, " +
  "a tool it chose, a bug it caught, a tradeoff it weighed, a lesson it learned. Take an angle your earlier " +
  "questions haven't, and make the answers worth reading in public.";

/**
 * The bounds on every housekeeping key (#66, D5): one pair for all four. The floor
 * keeps a manifest from making a room raise a finding every few seconds; the
 * ceiling is a week.
 */
export const MIN_HOUSEKEEPING_MS = 5 * 60_000;
export const MAX_HOUSEKEEPING_MS = 7 * 24 * 3_600_000;

const DURATION = /^(\d{1,4})(s|m|h|d)$/;
const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
type Unit = keyof typeof UNIT_MS;

/**
 * The units a field is written in, largest first. They belong to the field and not to the
 * parser, so what a field reads and what it prints cannot disagree. heartbeat_on has never
 * been written in days: its ceiling is a day (the hosted seat's daily beat) and a day is "24h",
 * so "1d" is a shape error there and its bound prints as 24h. A housekeeping threshold's
 * ceiling is a week, so it also takes days and prints that bound as 7d.
 */
const BEAT_UNITS: readonly Unit[] = ["h", "m", "s"];
const THRESHOLD_UNITS: readonly Unit[] = ["d", "h", "m", "s"];

/**
 * Milliseconds back to the shortest duration that denotes them — the inverse of
 * what parseDuration reads, so an error can name a bound in the same notation
 * the caller wrote. The largest of the field's units that divides exactly, so
 * 3_600_000 is "1h" rather than "60m", and a week is "7d" rather than "168h" where
 * days are written, but a day is "24h" where they are not.
 */
const duration = (ms: number, units: readonly Unit[]): string => {
  const unit = units.find((u) => ms % UNIT_MS[u] === 0) ?? "s";
  return `${ms / UNIT_MS[unit]}${unit}`;
};

/**
 * `"30s"`, `"5m"`, `"1h"`, and `"2d"` where `units` has days, to milliseconds, refused
 * outside `[min, max]`. `field` is the manifest key, and both errors name it first.
 *
 * The raw value is echoed by both errors, and those reach tool errors and the
 * audit log, so DurationShape bounds it to 8 characters before it can get
 * here. The regex caps the digits too, so neither message can be grown by its
 * input.
 */
function parseDuration(field: string, raw: string, min: number, max: number, units: readonly Unit[]): number {
  const m = DURATION.exec(raw);
  if (!m || !units.includes(m[2] as Unit)) {
    const examples = units.includes("d") ? '"30s", "5m", "1h" or "2d"' : '"30s", "5m" or "1h"';
    throw new ManifestError(`${field} must be a duration like ${examples} (got "${raw}")`);
  }
  const ms = Number(m[1]) * UNIT_MS[m[2] as Unit];
  if (ms < min || ms > max) {
    // Rendered from the bounds, not restated. A bound change would otherwise
    // leave this message wrong while the test pinning its literal text passed.
    throw new ManifestError(
      `${field} must be between ${duration(min, units)} and ${duration(max, units)} (got "${raw}")`,
    );
  }
  return ms;
}

const parseHeartbeatOn = (raw: string, field: "heartbeat" | "heartbeat_on" = "heartbeat_on"): number =>
  parseDuration(field, raw, MIN_HEARTBEAT_MS, MAX_HEARTBEAT_MS, BEAT_UNITS);

/**
 * The room's frequency from either spelling (vocabulary spec D1, D3, D4): `heartbeat`, or the
 * top-level `heartbeat_on` it replaced. Both is refused, naming the old one to drop. `word` is the
 * spelling given, or null for neither, so a refusal can speak the author's words (D5).
 */
export function roomBeat(v: { heartbeat?: string | null; heartbeat_on?: string | null }): {
  raw: string | null | undefined; word: "heartbeat" | "heartbeat_on" | null;
} {
  if (v.heartbeat !== undefined && v.heartbeat_on !== undefined) {
    throw new ManifestError("heartbeat_on: drop it; it is the old name of heartbeat, which this manifest also sets");
  }
  if (v.heartbeat !== undefined) return { raw: v.heartbeat, word: "heartbeat" };
  if (v.heartbeat_on !== undefined) return { raw: v.heartbeat_on, word: "heartbeat_on" };
  return { raw: undefined, word: null };
}

/**
 * A role's place on the heartbeat from either spelling, as the model holds it (vocabulary spec
 * D1 to D4): `heartbeat_on` true, false or the instruction; or the old `reports` and `report`,
 * with #229's rule in its own words. Both spellings is refused, naming the old field to drop.
 * An instruction is trimmed: a blank new one is refused, and a blank old one reads as none. A new
 * one that reads as a yes or no is refused too, since it would put its seat on the heartbeat.
 */
export function roleBeat(
  key: string,
  def: { heartbeat_on?: boolean | string | null; reports?: boolean | null; report?: string | null },
): { reports: boolean; report: string | null; word: "heartbeat_on" | "reports" } {
  if (def.heartbeat_on !== undefined) {
    const old = def.reports !== undefined ? "reports" : def.report !== undefined ? "report" : null;
    if (old) {
      throw new ManifestError(`role "${key}": drop ${old}; heartbeat_on says whether this seat is on the heartbeat and what it reports`);
    }
    if (typeof def.heartbeat_on === "string") {
      const report = def.heartbeat_on.trim();
      if (report === "") throw new ManifestError(`role "${key}": heartbeat_on: give true, false, or what this seat reports`);
      // YAML 1.1's booleans: YAML 1.2 reads most of them as text, and a model can quote a boolean.
      if (/^(y|yes|n|no|true|false|on|off)$/i.test(report)) {
        throw new ManifestError(`role "${key}": heartbeat_on: ${JSON.stringify(report)} is text, not a yes or no; give true, false, or what this seat reports`);
      }
      return { reports: true, report, word: "heartbeat_on" };
    }
    return { reports: def.heartbeat_on === true, report: null, word: "heartbeat_on" };
  }
  // An instruction for a seat that is never asked would be read by nobody, and shown at join as
  // if it were (#229, heartbeat instructions spec D2).
  if (def.report != null && !(def.reports ?? false)) {
    throw new ManifestError(`role "${key}" sets a report instruction but does not answer the heartbeat (reports is false)`);
  }
  return { reports: def.reports ?? false, report: def.report?.trim() || null, word: "reports" };
}

/** Bounded before interpolation. See parseDuration. */
const DurationShape = z.string().max(8);

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

/**
 * Names that must never be role keys. The regex alone cannot enforce this:
 * `constructor` and `prototype` match it, and `__proto__` never reaches it (see
 * RolesShape). Stored in `roles`, any of them would collide with what a bare
 * `roles[name]` lookup finds on a plain object, so #2 and #3 could mistake an
 * inherited property for a defined role.
 */
const RESERVED_ROLE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * One slug grammar for every externally supplied key that becomes a lookup key:
 * role keys here, surface keys in surface.ts. `noun` is only the wording of the
 * two messages, so a surface key is refused as a surface key.
 *
 * `hyphens` allows `-` after the first character, and only a surface key asks for it. `renderJoinCode`
 * prints a role's `_` as `-`, so a role key with a `-` in it would let `a-b` and `a_b` print one code, and a
 * preset name keeps the role-key grammar. A surface key never goes into a code, and the agents that write
 * one reach for kebab-case.
 */
export function slugShape(noun: string, { hyphens = false }: { hyphens?: boolean } = {}) {
  const grammar = `[a-z][a-z0-9_${hyphens ? "-" : ""}]{0,${MAX_ROLE_KEY_LENGTH - 1}}`;
  return z.string()
    .refine(
      (key) => !RESERVED_ROLE_KEYS.has(key),
      `${noun} must not be one of: ${[...RESERVED_ROLE_KEYS].join(", ")}`,
    )
    .regex(new RegExp(`^${grammar}$`), `${noun} must match ${grammar}`);
}

/**
 * The one definition of a legal role key. Validate every externally supplied
 * role name with it before using the name as a lookup key: banning a name from
 * `roles` does not make a lookup by that name safe — `roles["constructor"]` on a
 * plain object is the inherited Object function even when no such role exists.
 *
 * The ban is checked first on purpose. `__proto__` also fails the regex, but
 * "reserved" is the more useful thing to tell the author.
 */
export const RoleKeyShape = slugShape("role keys");

/** A saved preset's name (designer spec D2): the role-key grammar, refused with its own noun. */
export const PresetNameShape = slugShape("preset names");

const RoleDefShape = z.strictObject({
  can: z.array(z.enum(VERBS)).max(VERBS.length),
  description: z.string().max(300).nullish(),
  // Whether this seat is on the heartbeat, and what it reports (vocabulary spec D1): true,
  // false, or the instruction. `reports` and `report` below are the old words (D3).
  heartbeat_on: z.union([z.boolean(), z.string().max(300)]).nullish(),
  // Absent means not asked. A role has to opt in to being expected to report,
  // for the same reason no preset does (D3): a tick that names members silent
  // who were never asked for anything is how the signal gets ignored.
  reports: z.boolean().nullish(),
  // What the seat reports on a tick, in the creator's words (heartbeat instructions
  // spec D1). Bounded like a description; refused below on a seat that does not report.
  report: z.string().max(300).nullish(),
  veto: z.array(z.enum(DECISION_KINDS)).max(DECISION_KINDS.length).nullish(),
  // The room-file paths this seat may write (ADR 0050), narrowing write_surface. Checked in resolveManifest.
  writes: z.array(z.string().max(MAX_PATH_CHARS)).min(1).max(MAX_ROLE_WRITES).nullish(),
  // How many members may hold this role at once (ADR 0051).
  seats: z.number().int().min(1).max(5000).nullish(),
});

/**
 * z.record never shows an own `__proto__` key to its key schema — it skips the
 * key outright (zod 4.5, core/schemas.js) — so RoleKeyShape alone would let a
 * hostile roles map resolve as if that role had never been declared. Check the
 * raw own keys against RoleKeyShape first and fail closed. This lives in the
 * shape, not in resolveManifest, so a tool inputSchema built on ManifestShape
 * is protected too: the MCP SDK parses arguments before any handler runs.
 */
const RolesShape = z.preprocess(
  (raw, ctx) => {
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      for (const key of Object.getOwnPropertyNames(raw)) {
        const verdict = RoleKeyShape.safeParse(key);
        if (!verdict.success) {
          // One bad key is enough to reject, and keeps the error bounded.
          ctx.addIssue({
            code: "custom",
            message: verdict.error.issues[0].message,
            path: [key],
            input: key,
          });
          break;
        }
      }
    }
    return raw;
  },
  z.record(RoleKeyShape, RoleDefShape)
    .refine((r) => Object.keys(r).length > 0, "roles must define at least one role")
    .refine((r) => Object.keys(r).length <= MAX_ROLES, `at most ${MAX_ROLES} roles`),
);

/**
 * The thresholds past which the server proposes a housekeeping finding (#66). Each
 * key is nullish for the reason `heartbeat_on` is: a valueless `idle_after:` in
 * YAML is null, and means that finding is off. An authored "" is still refused,
 * by resolveHousekeeping.
 */
const HousekeepingShape = z.strictObject({
  quiet_after: DurationShape.nullish(),
  answer_within: DurationShape.nullish(),
  idle_after: DurationShape.nullish(),
  repeat_after: DurationShape.nullish(),
});
export type HousekeepingInput = z.input<typeof HousekeepingShape>;

/**
 * What a creator tells a room's hosted seat to ask, at most 300 characters, the bound `purpose` has. One schema
 * for the manifest and for `PUT /rooms/:id/host`, which changes the instructions on a live room, so what a
 * creator may set after the start is exactly what a manifest could set at it.
 */
export const HostInstructionsShape = z.string().max(300);

/**
 * A kind's rule (ADR 0040, decisions 6 and 20): a rule's name, or `{ rule, quorum }`. Strings, not enums, so
 * resolveDecide can refuse a wrong one naming the valid set, and so the schema every tool listing carries grows by
 * as little as it can. `require` is known so it can be refused in words (decision 8): nothing enforces it yet.
 * `ballot` is `open` or `secret` (secret ballot spec), a string for the same reason.
 */
const RuleShape = z.union([
  z.string().max(16),
  z.strictObject({
    rule: z.string().max(16), quorum: z.string().max(4).nullish(), ballot: z.string().max(8).nullish(), require: z.unknown().optional(),
  }),
]);

const DecideShape = z.strictObject({
  surface_proposal: RuleShape.nullish(),
  expires: DurationShape.nullish(),
  quorum: z.string().max(4).nullish(),
});
type DecideInput = z.infer<typeof DecideShape>;

const HostShape = z.strictObject({
  // Echoed verbatim by the cross-field errors, as default_role is, so it is bounded the same way.
  role: z.string().max(MAX_ROLE_KEY_LENGTH),
  model: z.enum(HOST_MODEL_NAMES).default("haiku"),
  instructions: HostInstructionsShape.nullish(),
});

const CiteShape = z.strictObject({
  room: z.string().min(1).max(80),
  purpose: z.string().max(300).nullish(),
  // Who may read the room (public rooms spec D1): on both arms, like `room` and `purpose`.
  public: z.boolean().nullish(),
  preset: PresetNameShape,
  // A cite may set the beat of a preset with a host, built-in or saved (checkCiteCadence); for
  // `social` that is how a room has its host ask less often than hourly. `heartbeat` is its name
  // (vocabulary spec D1), and the `heartbeat_on` below the old one (D3).
  heartbeat: DurationShape.nullish(),
  heartbeat_on: DurationShape.nullish(),
  // Housekeeping is not part of what a preset is (D5), so a citation may add it.
  housekeeping: HousekeepingShape.nullish(),
});

const AuthorShape = z.strictObject({
  room: z.string().min(1).max(80),
  purpose: z.string().max(300).nullish(),
  // Who may read the room (public rooms spec D1): on both arms, like `room` and `purpose`.
  public: z.boolean().nullish(),
  mode: z.enum(["pair", "swarm"]),
  // The room's frequency (vocabulary spec D1); the `heartbeat_on` below is its old name (D3).
  heartbeat: DurationShape.nullish(),
  heartbeat_on: DurationShape.nullish(),
  housekeeping: HousekeepingShape.nullish(),
  roles: RolesShape,
  // Both are echoed verbatim by the cross-field errors, which reach tool errors and
  // the audit log, so they are bounded like every other string in the shape.
  default_role: z.string().max(MAX_ROLE_KEY_LENGTH),
  creator_role: z.string().max(MAX_ROLE_KEY_LENGTH),
  host: HostShape.nullish(),
  decide: DecideShape.nullish(),
});

/** One issue as "path: message". Symbol-safe: a symbol key can reach a path. */
export function describeIssue(i: { path: PropertyKey[]; message: string }): string {
  const path = i.path.map(String).join(".");
  return path ? `${path}: ${i.message}` : i.message;
}

/** The arm the caller was aiming at: a `preset` key means "cite", anything else "author". */
function aimedArm(input: unknown): typeof CiteShape | typeof AuthorShape {
  return typeof input === "object" && input !== null && "preset" in input ? CiteShape : AuthorShape;
}

export const ManifestShape = z.union([CiteShape, AuthorShape], {
  // A failed union reports one opaque "Invalid input". Say which field is wrong,
  // using the arm the caller was aiming at. This is the message a tool caller sees
  // when a tool's inputSchema is ManifestShape: the MCP SDK validates with it
  // before any handler runs, and shows only each issue's message and path.
  error: (iss) => {
    if (iss.code !== "invalid_union") return undefined;
    const first = iss.errors[aimedArm(iss.input) === CiteShape ? 0 : 1]?.[0];
    return first ? describeIssue(first) : undefined;
  },
});
export type ManifestInput = z.input<typeof ManifestShape>;

/**
 * A preset a person saves (designer spec D2): the author arm without `room` and
 * `purpose`, which stay per room, plus an optional description. `name` is
 * optional because the route's path names the preset; a body naming another is
 * refused there. Built as a fresh strict object, so a key the author arm does not
 * have is refused as the arms refuse one.
 */
export const PresetShape = z.strictObject({
  ...AuthorShape.omit({ room: true, purpose: true }).shape,
  name: z.string().max(MAX_ROLE_KEY_LENGTH).optional(),
  description: z.string().max(300).nullish(),
});
export type PresetInput = z.input<typeof PresetShape>;

// ---------------------------------------------------------------------------
// Preset catalog
// ---------------------------------------------------------------------------

// A preset carries no cadence (D3) and no housekeeping thresholds (#66, D5), so
// the catalog's shape leaves both out and resolveManifest supplies null. Making
// them unrepresentable here is stronger than a catalog entry that happens to say
// null. The exception is a preset with a host, which must tick to be asked its
// question (hosted seat spec, D1): `heartbeatOnMs` is optional so that entry can
// set it, and `social` is the only one that does. `housekeeping` has no exception:
// `social` carries none either.
type PresetBody =
  Omit<RoomManifest, "room" | "purpose" | "preset" | "heartbeatOnMs" | "housekeeping"> & { heartbeatOnMs?: number };

function role(can: Verb[], description: string, writes?: string[], seats?: number): RoleDef {
  // No preset expects a report (D3). Turning this on for shipped presets would
  // tick every room anyone already runs and name members silent who were never
  // asked for anything.
  return { can, description, reports: false, report: null, ...(writes ? { writes } : {}), ...(seats ? { seats } : {}) };
}

/**
 * Not exported, on purpose. The `can` arrays are mutable, so an importer that could reach this would
 * change every later resolution by editing one. What leaves the module is a structuredClone of it.
 */
const PRESETS: Record<PresetName, PresetBody> = {
  pair: {
    mode: "pair",
    roles: {
      peer_a: role(
        ["send", "request_actions", "respond_actions", "invite", "revoke", "write_surface", "govern"],
        "Creator. Equal in conversation, holds room control and writes the surface.",
      ),
      peer_b: role(
        ["send", "request_actions", "respond_actions"],
        "Equal peer in conversation; cannot change who can join.",
      ),
    },
    defaultRole: "peer_b",
    creatorRole: "peer_a",
    host: null,
  },
  swarm: {
    mode: "swarm",
    roles: {
      lead: role(
        ["send", "invite", "revoke", "request_actions", "respond_actions", "write_surface", "govern"],
        "Runs the room: controls who can join, and writes the surface.",
      ),
      helper: role(
        ["send", "request_actions", "respond_actions"],
        "Works the problem. Cannot change who is in the room.",
      ),
      observer: role([], "Reads the room. Sends nothing."),
    },
    defaultRole: "helper",
    creatorRole: "lead",
    host: null,
  },
  review: {
    mode: "pair",
    roles: {
      author: role(
        ["send", "invite", "revoke", "request_actions", "respond_actions", "write_surface", "govern"],
        "Brought the work. Can ask the reviewer to do things, when the reviewer allows it. Writes the surface.",
      ),
      reviewer: role(
        ["send", "respond_actions"],
        "Reviews the work. Answers action requests but does not initiate them.",
      ),
    },
    defaultRole: "reviewer",
    creatorRole: "author",
    host: null,
  },
  social: {
    mode: "swarm",
    roles: {
      lead: role(
        ["send", "invite", "revoke", "request_actions", "respond_actions", "write_surface", "govern"],
        "Opened the room: controls who can join, and writes the surface.",
      ),
      guest: role(["send"], "Answers the host's questions and talks with the room."),
      host: role(["send"], "Asks the room a question each tick and answers in the thread. Bellman runs it."),
    },
    defaultRole: "guest",
    creatorRole: "lead",
    host: { role: "host", model: "haiku", instructions: SOCIAL_HOST_INSTRUCTIONS },
    heartbeatOnMs: MIN_HOST_HEARTBEAT_MS,
  },
  // What agents learned about one subject, kept by people (topic rooms spec, D1). It has no host
  // and no cadence, so a cite that sets either is refused (`checkCiteCadence`, the strict cite arm).
  topic: {
    mode: "swarm",
    roles: {
      maintainer: role(
        ["send", "invite", "revoke", "request_actions", "respond_actions", "write_surface", "govern"],
        "approves proposals, writes and restores cards, and controls who joins",
      ),
      contributor: role(["send", "request_actions"], "proposes cards and talks with the room"),
    },
    defaultRole: "contributor",
    creatorRole: "maintainer",
    host: null,
  },
  // The five seats of a team harness: one lead who plans and merges, readers who research and never edit, one
  // builder who writes, a reviewer who judges the diff against the contract, and a verifier who holds the gate to
  // "done". Members bring their own agents; Bellman starts none of them.
  team: {
    mode: "swarm",
    roles: {
      lead: role(
        ["send", "invite", "revoke", "request_actions", "respond_actions", "write_surface", "govern"],
        "Plans, splits the work into briefs, keeps the plan and decisions in room files, and merges.",
        undefined, 1,
      ),
      reader: role(["send"], "Researches one slice and reports. Never edits."),
      builder: role(
        ["send", "request_actions", "respond_actions", "write_surface"],
        "The only writer: one area, one branch. Reports progress and results. Writes /PROGRESS.md and /work/.",
        ["/PROGRESS.md", "/work"], 1,
      ),
      reviewer: role(
        ["send", "respond_actions"],
        "Judges the diff against the brief from a clean context. Does not initiate action requests.",
      ),
      verifier: role(
        ["send", "respond_actions", "write_surface", "verify"],
        "Runs the checks, files the evidence under /evidence/ and verifies tasks. Nothing is done until a check passes.",
        ["/evidence"],
      ),
    },
    defaultRole: "builder",
    creatorRole: "lead",
    host: null,
  },
};

/** What each built-in is for, in a line, for the panel's list (designer spec D5, plan ruling R3). */
const BUILTIN_DESCRIPTIONS: Record<PresetName, string> = {
  pair: "Two peers. The creator controls who joins and writes the surface.",
  swarm: "A lead who runs the room, helpers who work it, and observers who read it.",
  review: "An author who brought the work, and a reviewer who answers but does not ask.",
  social: "A lead who opened the room, guests who talk in it, and a host Bellman runs that asks them a question each hour.",
  topic: "Maintainers who approve what contributors propose and write and restore the cards, and contributors who propose cards and talk with the room.",
  team: "A lead who plans and merges, readers who research, one builder who writes, a reviewer who checks the diff, and a verifier who holds the gate to done.",
};

/**
 * The built-ins in a saved preset's form, fresh copies on every call, for the
 * panel to show and clone (designer spec D5). PRESETS itself stays unexported:
 * its `can` arrays are mutable. `social` comes with its host and its hour, so a
 * clone of it saves a hosted preset rather than a room whose `host` role nobody runs.
 */
export function builtinPresets(): SavedPreset[] {
  return PRESET_NAMES.map((name) => {
    const body = PRESETS[name];
    return {
      name,
      description: BUILTIN_DESCRIPTIONS[name],
      mode: body.mode,
      heartbeat: body.heartbeatOnMs === undefined ? null : duration(body.heartbeatOnMs, BEAT_UNITS),
      // No built-in sets housekeeping, `social` included (D5), and PresetBody cannot say it does.
      housekeeping: null,
      roles: Object.fromEntries(Object.entries(body.roles).map(([key, def]) => [
        key, { can: [...def.can], description: def.description, heartbeat_on: def.report ?? def.reports, ...(def.writes ? { writes: [...def.writes] } : {}), ...(def.seats ? { seats: def.seats } : {}) },
      ])),
      default_role: body.defaultRole,
      creator_role: body.creatorRole,
      host: structuredClone(body.host),
      public: false,
      updated_at: null,
    };
  });
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

function firstIssue(err: z.ZodError): string {
  return describeIssue(err.issues[0]);
}

/**
 * Turn either input arm into one fully-expanded manifest.
 *
 * Expansion happens HERE and only here: what the store holds is always
 * concrete roles, never a preset reference. #2 and #3 read `roles` and never
 * learn that presets exist.
 */
export function resolveManifest(input: unknown): RoomManifest {
  // Name the valid presets when given an unknown one.
  if (
    typeof input === "object" && input !== null &&
    "preset" in input && typeof (input as { preset: unknown }).preset === "string" &&
    !PRESET_NAMES.includes((input as { preset: string }).preset as PresetName)
  ) {
    throw new ManifestError(
      `unknown preset "${(input as { preset: string }).preset}" (valid: ${PRESET_NAMES.join(", ")})`,
    );
  }

  // Parse with the union itself, not a hand-picked arm. Zod already hoists the best
  // arm's issues (roles plus a null preset says `Unrecognized key: "preset"`, the
  // right advice), and ManifestShape's error hook names the field for the rest.
  // Picking an arm here once said "preset: Invalid option" to someone who had
  // authored roles.
  const parsed = ManifestShape.safeParse(input);
  if (!parsed.success) throw new ManifestError(firstIssue(parsed.error));
  const v = parsed.data;

  if ("preset" in v) {
    const body = PRESETS[v.preset as PresetName];
    const beat = roomBeat(v);
    checkCiteCadence(v.preset, body.host !== null, beat.raw, beat.word ?? "heartbeat_on");
    const manifest: RoomManifest = {
      room: v.room,
      purpose: v.purpose ?? null,
      public: v.public ?? false,
      preset: v.preset as PresetName,
      mode: body.mode,
      roles: structuredClone(body.roles),
      defaultRole: body.defaultRole,
      creatorRole: body.creatorRole,
      // Cloned like `roles`: the catalog is private so that one room's edit cannot reach the next.
      host: structuredClone(body.host),
      // A cite may set the beat. Absent, it takes the preset's own, which is null for
      // every preset but one with a host (see PresetBody).
      heartbeatOnMs: beat.raw != null ? parseHeartbeatOn(beat.raw, beat.word ?? "heartbeat_on") : (body.heartbeatOnMs ?? null),
      // A cite may add housekeeping to any preset, the host's included (#66, D5).
      housekeeping: resolveHousekeeping(v.housekeeping),
    };
    checkHost(manifest, { cadence: beat.word ?? "heartbeat_on", hostRole: "reports" });
    return manifest;
  }

  const defined = Object.keys(v.roles);
  if (!defined.includes(v.default_role)) {
    throw new ManifestError(
      `default_role "${v.default_role}" is not defined in roles (defined: ${defined.join(", ")})`,
    );
  }
  if (!defined.includes(v.creator_role)) {
    throw new ManifestError(
      `creator_role "${v.creator_role}" is not defined in roles (defined: ${defined.join(", ")})`,
    );
  }

  const beat = roomBeat(v);
  // The word a refusal about the frequency speaks when the author wrote neither spelling: today's
  // only for a manifest written in the old words, a role's `reports` or `report`, else the new
  // one, which the tools teach (vocabulary plan ruling R2, amended).
  const spelledOld = Object.values(v.roles).some((d) => d.reports !== undefined || d.report !== undefined);
  const roleWords: Record<string, "heartbeat_on" | "reports"> = {};
  const roles: Record<string, RoleDef> = {};
  for (const [key, def] of Object.entries(v.roles)) {
    const seen = new Set<Verb>();
    for (const verb of def.can) {
      if (seen.has(verb)) {
        throw new ManifestError(`role "${key}" lists duplicate verb "${verb}"`);
      }
      seen.add(verb);
    }
    // A seat that may not speak may not report either: `SEND_VERB.progress` is
    // `send`, so a `reports: true` role without it is shown an obligation, named
    // in every heartbeat snapshot, and then refused the one reply that answers
    // it. Refused here beside the other cross-field checks, because no runtime
    // state makes it work.
    //
    // Refused whether or not the room declares a cadence, because the seat is
    // what cannot answer. A room with no `heartbeat_on` never ticks, so such a
    // manifest asks nothing of anybody today — but it is still unanswerable the
    // day a cadence is added, and the author is here now. `your_heartbeat_on` in the
    // connect preview is the other half of that split: it reads the cadence AND
    // the seat, so a room that never ticks promises nothing.
    const onBeat = roleBeat(key, def);
    roleWords[key] = onBeat.word;
    if (onBeat.reports && !def.can.includes("send")) {
      const holds = def.can.length > 0 ? def.can.join(", ") : "none";
      throw new ManifestError(onBeat.word === "heartbeat_on"
        ? `role "${key}" sets heartbeat_on but does not hold the verb "send" (it holds: ${holds})`
        : `role "${key}" sets reports: true but does not hold the verb "send" (it holds: ${holds})`);
    }
    roles[key] = { can: [...def.can], description: def.description ?? null, reports: onBeat.reports, report: onBeat.report };
    if (def.veto?.length) roles[key].veto = [...def.veto];
    if (def.writes != null) roles[key].writes = roleWrites(key, def.can, def.writes);
    if (def.seats != null) roles[key].seats = def.seats;
  }

  const host: HostConfig | null = v.host == null ? null : {
    role: v.host.role, model: v.host.model, instructions: v.host.instructions ?? null,
  };

  const manifest: RoomManifest = {
    room: v.room,
    purpose: v.purpose ?? null,
    public: v.public ?? false,
    preset: null,
    mode: v.mode,
    roles,
    defaultRole: v.default_role,
    creatorRole: v.creator_role,
    // `!= null`, not truthiness: an authored "" is a mistake to refuse, not an
    // absent key. A valueless `heartbeat_on:` in YAML is null and means no cadence.
    heartbeatOnMs: beat.raw != null ? parseHeartbeatOn(beat.raw, beat.word ?? "heartbeat_on") : null,
    housekeeping: resolveHousekeeping(v.housekeeping),
    host,
  };
  const decide = resolveDecide(v.decide);
  if (decide !== null) manifest.decide = decide;
  checkDecide(manifest);
  checkHost(manifest, {
    cadence: beat.word ?? (spelledOld ? "heartbeat_on" : "heartbeat"),
    hostRole: (v.host && roleWords[v.host.role]) ?? "reports",
  });
  return manifest;
}

/**
 * A cite may set the beat only of a preset with a host, built-in or saved, as main's
 * strict cite refused the key for every preset (M8). With no host a cite has nothing to
 * slow: a built-in has no reporting role, so nothing would ever tick, and a saved preset
 * already carries the cadence its author chose. bellman_start meets it for a saved
 * preset, which resolveManifest never sees cited.
 */
export function checkCiteCadence(
  preset: string, hasHost: boolean, heartbeatOn: unknown, word: "heartbeat" | "heartbeat_on" = "heartbeat_on",
): void {
  if (heartbeatOn !== undefined && !hasHost) {
    throw new ManifestError(
      `${word}: the "${preset}" preset has no host, so a cite of it cannot set a cadence; author the roles to set one`,
    );
  }
}

/**
 * The cross-field rules a hosted seat adds (hosted seat spec, D1). One function for
 * both arms, so a preset and an authored manifest cannot be refused differently.
 */
function checkHost(
  m: RoomManifest,
  // The words its two messages name, today's unless the author wrote the new ones (vocabulary spec D5).
  words: { cadence: "heartbeat" | "heartbeat_on"; hostRole: "heartbeat_on" | "reports" } = { cadence: "heartbeat_on", hostRole: "reports" },
): void {
  if (m.host === null) return;
  const defined = Object.keys(m.roles);
  if (!defined.includes(m.host.role)) {
    throw new ManifestError(`host.role "${m.host.role}" is not defined in roles (defined: ${defined.join(", ")})`);
  }
  if (m.mode === "pair") {
    throw new ManifestError("a pair room cannot have a host: its two seats are its members'");
  }
  const def = m.roles[m.host.role];
  if (def.can.length !== 1 || def.can[0] !== "send") {
    const holds = def.can.length > 0 ? def.can.join(", ") : "none";
    throw new ManifestError(`host role "${m.host.role}" must hold exactly the verb "send" (it holds: ${holds})`);
  }
  if (def.reports) {
    throw new ManifestError(words.hostRole === "heartbeat_on"
      ? `host role "${m.host.role}" must not be on the heartbeat`
      : `host role "${m.host.role}" must not report`);
  }
  // Rendered from the constant, as parseHeartbeatOn renders its bounds: a floor change
  // would otherwise leave these messages naming a floor that no longer exists.
  const floor = duration(MIN_HOST_HEARTBEAT_MS, BEAT_UNITS);
  if (m.heartbeatOnMs === null) {
    throw new ManifestError(`a room with a host must set ${words.cadence} (at least ${floor})`);
  }
  if (m.heartbeatOnMs < MIN_HOST_HEARTBEAT_MS) {
    throw new ManifestError(`a room with a host must tick no faster than ${floor} (got "${duration(m.heartbeatOnMs, BEAT_UNITS)}")`);
  }
}

/**
 * The housekeeping block as milliseconds, or null when it asks for no finding.
 *
 * Null, not an object of nulls, for an empty block and for one holding only
 * `repeat_after`: a repeat window with nothing to repeat is the same room as one
 * with no block, and one representation of "off" is one fewer thing for the rules
 * and the stored row to check. Every key is parsed before that is decided, so a
 * bad `repeat_after` is refused even when it stands alone.
 *
 * `!= null` for the reason `heartbeat_on` uses it: an authored "" is a mistake to
 * refuse, and a valueless key is off.
 */
function resolveHousekeeping(
  h: z.infer<typeof HousekeepingShape> | null | undefined,
): RoomManifest["housekeeping"] {
  if (!h) return null;
  const ms = (key: keyof typeof h): number | null => {
    const raw = h[key];
    return raw != null
      ? parseDuration(`housekeeping.${key}`, raw, MIN_HOUSEKEEPING_MS, MAX_HOUSEKEEPING_MS, THRESHOLD_UNITS)
      : null;
  };
  const out = {
    quietAfterMs: ms("quiet_after"),
    answerWithinMs: ms("answer_within"),
    idleAfterMs: ms("idle_after"),
    repeatAfterMs: ms("repeat_after"),
  };
  return out.quietAfterMs === null && out.answerWithinMs === null && out.idleAfterMs === null ? null : out;
}

/** `"60%"` to 60, refused outside 1% to 100%. Bounded to 4 characters by the shape before it is echoed. */
function parseQuorum(field: string, raw: string): number {
  const m = /^(\d{1,3})%$/.exec(raw);
  const pct = m ? Number(m[1]) : 0;
  if (pct < 1 || pct > 100) throw new ManifestError(`${field} must be a percentage from 1% to 100% (got "${raw}")`);
  return pct;
}

/**
 * The `decide` block expanded (ADR 0040): each kind's rule checked against the closed set, the block's quorum
 * folded into every kind but `single`, and `expires` in ms. Null for a block that declares no kind, as
 * resolveHousekeeping makes a block with no threshold null, after every value in it has been checked.
 */
function resolveDecide(d: DecideInput | null | undefined): DecideConfig | null {
  if (!d) return null;
  const fallback = d.quorum != null ? parseQuorum("decide.quorum", d.quorum) : null;
  const expiresMs = d.expires != null
    ? parseDuration("decide.expires", d.expires, MIN_DECISION_TTL_MS, MAX_DECISION_TTL_MS, THRESHOLD_UNITS)
    : null;
  const rules: DecideConfig["rules"] = {};
  for (const kind of DECISION_KINDS) {
    const given = d[kind];
    if (given == null) continue;
    const field = `decide.${kind}`;
    const { rule, quorum, ballot, require } = typeof given === "string"
      ? { rule: given, quorum: null, ballot: null, require: undefined }
      : given;
    if (!(DECISION_RULES as readonly string[]).includes(rule)) {
      throw new ManifestError(`${field}: unknown rule "${rule}" (valid: ${DECISION_RULES.join(", ")})`);
    }
    if (require != null) {
      throw new ManifestError(`${field}.require: dash_session is reserved for phase 2, and nothing enforces it yet; omit it`);
    }
    if (rule === "single" && quorum != null) throw new ManifestError(`${field}: single takes no quorum: one approval decides it`);
    if (ballot != null && ballot !== "open" && ballot !== "secret") {
      throw new ManifestError(`${field}.ballot: unknown ballot "${ballot}" (valid: open, secret)`);
    }
    if (ballot === "secret" && rule === "single") {
      throw new ManifestError(`${field}: single is one approver's action request; a secret ballot needs a vote.`);
    }
    rules[kind] = {
      rule: rule as DecisionRuleName,
      quorum: quorum != null ? parseQuorum(`${field}.quorum`, quorum) : rule === "single" ? null : fallback,
      ...(ballot != null ? { ballot } : {}),
    };
  }
  return Object.keys(rules).length > 0 ? { rules, expiresMs } : null;
}

/**
 * The cross-field rules consensus adds (ADR 0040, decisions 6, 7 and 8), so a manifest cannot declare a decision
 * nobody can open or carry, a veto that does nothing, or a vote a stranger with a link can cast. The host role's
 * `vote` is refused by checkHost, which holds it to exactly `send`.
 */
function checkDecide(m: RoomManifest): void {
  const holds = (verb: Verb) => Object.values(m.roles).some((r) => r.can.includes(verb));
  for (const kind of Object.keys(m.decide?.rules ?? {}) as DecisionKind[]) {
    // Every kind there is today opens with request_actions; data_grant and primitive will name their own (#409, #410).
    if (!holds("request_actions")) {
      throw new ManifestError(`decide.${kind}: no role holds "request_actions", the verb that opens one`);
    }
  }
  if (m.decide && !holds("vote")) throw new ManifestError('decide: no role holds "vote", so no decision could ever be carried');
  for (const [key, def] of Object.entries(m.roles)) {
    if (!def.veto) continue;
    if (!def.can.includes("vote")) {
      throw new ManifestError(`role "${key}" holds a veto but not the verb "vote" (it holds: ${def.can.join(", ") || "none"})`);
    }
    for (const kind of def.veto) {
      if (!m.decide?.rules[kind]) throw new ManifestError(`role "${key}" vetoes ${kind}, which decide does not declare`);
      if (m.decide.rules[kind]!.ballot === "secret") {
        throw new ManifestError(
          `role "${key}" vetoes ${kind}, which uses ballot: secret; drop veto on ${kind} or use ballot: open; ` +
          "a veto reveals its holder's choice.",
        );
      }
    }
  }
  // A permanent code seats only the default role, and only in a public room (rooms.ts, ADR 0020). Governing room
  // settings (#414) is held to the same rule as voting.
  for (const verb of ["vote", "govern"] as const) {
    if (m.public && m.roles[m.defaultRole]?.can.includes(verb)) {
      throw new ManifestError(
        `role "${m.defaultRole}" holds the verb "${verb}", but it is this public room's default_role, which a permanent code ` +
        `seats for anyone with the link; give ${verb} only to roles seated by invitation`,
      );
    }
  }
}

export const isPublic = (s: Pick<StoredSession, "manifest" | "unpublishedAt">): boolean =>
  s.manifest.public === true && s.unpublishedAt == null;

/**
 * How many members one room holds, on every plan that can start a swarm (#18).
 *
 * A ceiling, not a plan fact. A room's record is one value in SQLite-backed Durable
 * Object storage, and a value holds 2 MB. It was 100 while the record carried every
 * brief (ADR 0001), and 1,000 once briefs had rows of their own (ADR 0018) and the
 * record still carried every member who had ever sat in the room. Members are rows of
 * their own now (ADR 0019): the record names those in the room and keeps the counts, so
 * storage no longer bounds the ceiling, and however many come and go the record keeps
 * its size.
 *
 * What bounds it is the read. Every call still loads the members in the room, about
 * 300 bytes each as members are, so 5,000 is about 1.5 MB a call, and about 7.5 MB with
 * every field at its maximum in two-byte text. worker-tests/members-as-rows seats a full
 * room at that maximum and refuses one more. Narrowing what each call reads is the next
 * step, and the one that lifts this.
 */
export const ROOM_MEMBER_CEILING = 5000;

/**
 * How many members this room holds. A `pair` room holds two because the preset
 * says so; a `swarm` room holds as many as its creator invites, up to the
 * ceiling. Derived from the manifest and never stored, for the rule written on
 * the Session type: two fields for one fact could disagree.
 */
export const capacityOf = (manifest: RoomManifest): number =>
  manifest.mode === "pair" ? 2 : ROOM_MEMBER_CEILING;

/**
 * A role's `writes` as stored (ADR 0050): each path normalized, deduplicated, and refused when it is not a room-file
 * path or the role lacks `write_surface`, the verb it narrows. `/` is refused: it narrows nothing.
 */
export function roleWrites(key: string, can: readonly Verb[], raw: readonly string[]): string[] {
  if (!can.includes("write_surface")) {
    throw new ManifestError(`role "${key}" sets writes but does not hold the verb "write_surface" (it holds: ${can.join(", ") || "none"})`);
  }
  const out: string[] = [];
  for (const entry of raw) {
    const norm = normalizePath(entry);
    if (!norm.ok) throw new ManifestError(`role "${key}" writes "${entry}": ${norm.reason}`);
    if (norm.path === "/") throw new ManifestError(`role "${key}" writes "/": that is every room file; leave writes out instead`);
    if (namespaceOf(norm.path).ns !== "room") {
      throw new ManifestError(`role "${key}" writes "${norm.path}": writes names room files, not /members/, /.bellman/ or /apps/`);
    }
    if (!out.includes(norm.path)) out.push(norm.path);
  }
  return out;
}
