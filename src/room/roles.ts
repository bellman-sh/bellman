import type { Member, RoomManifest, Verb } from "../types.js";
import type { StoredSession } from "../storage/stored-session.js";

/**
 * The verbs a role holds — one of the two places `manifest.roles` is indexed;
 * `mustReport` below is the other.
 *
 * Fails closed: a role the manifest does not define holds nothing. No tool path
 * produces that today, because both seats are assigned from `creatorRole` and
 * `defaultRole`, which resolveManifest checked against `roles`. But sessions
 * round-trip through JSON in Durable Objects and #3 is about to make join codes
 * carry a role, so an unrecognised seat holds no authority rather than throwing.
 *
 * `Object.hasOwn` rather than a bare lookup. Every name reachable on
 * Object.prototype happens to have no `can`, so this is not what stops
 * `roles["constructor"]` today — RoleKeyShape's ban is. It is here so the
 * accessor stays total under a rewrite.
 *
 * The optional chain is the other half of total, and `hasOwn` alone was not it
 * (#91): an own key is not proof of a `RoleDef`, and a key mapping to null or
 * undefined threw a TypeError on `.can` — the exact failure failing closed
 * exists to avoid. Both are needed. `hasOwn` rejects an inherited role that
 * does have a `can`, which the chain alone would return; the chain survives a
 * malformed own value, which `hasOwn` alone did not. There is a test for each.
 */
export function verbsOfRole(manifest: RoomManifest, role: string): readonly Verb[] {
  return Object.hasOwn(manifest.roles, role) ? manifest.roles[role]?.can ?? [] : [];
}

/**
 * Whether this seat must answer the room's heartbeat tick — the other place
 * `manifest.roles` is indexed, and it fails closed for the same reason
 * `verbsOfRole` does: a role the manifest does not define is asked for nothing.
 *
 * `Object.hasOwn` rather than a bare lookup, so the accessor stays total under a
 * rewrite. `roles["constructor"]` on a plain object is the inherited Object
 * function, which has no `reports`, but relying on that is relying on the shape
 * of something else. The optional chain carries the other half, for the reason
 * `verbsOfRole` gives: #91 was reported against that accessor and this one had
 * it too, being the other place `manifest.roles` is indexed.
 */
export function mustReport(manifest: RoomManifest, role: string): boolean {
  return Object.hasOwn(manifest.roles, role) ? manifest.roles[role]?.reports ?? false : false;
}

/**
 * Whether this member's seat may perform `verb`: null when it may, otherwise the
 * sentence the tool hands back.
 *
 * Takes a Session and a Member and NOT an Identity, deliberately. `Identity.role`
 * ("member" | "admin") is platform authority over an org and buys nothing inside
 * a room; an org admin is not automatically anything in a room, and a room's
 * creator need not be an org admin. Keeping Identity out of this signature means
 * the compiler enforces that, not a convention.
 *
 * DO NOT add an Identity parameter. See the design's D2, and the grep invariant
 * in tests/tools/verbs.test.ts.
 *
 * Everything interpolated is server-controlled: `roomRole` is assigned from a
 * manifest role name (RoleKeyShape: `[a-z][a-z0-9_]{0,30}`) and verbs come from
 * the closed enum, so nothing here needs bounding or escaping.
 */
export function denyVerb(session: StoredSession, me: Member, verb: Verb): string | null {
  const held = verbsOfRole(session.manifest, me.roomRole);
  if (held.includes(verb)) return null;
  const holds = held.length > 0 ? held.join(", ") : "none";
  return `your role "${me.roomRole}" does not hold the verb "${verb}" (it holds: ${holds}).`;
}

/** The room-file paths a role may write (ADR 0050), or null when its `write_surface` is unnarrowed. Fails closed like `verbsOfRole`. */
export function writesOfRole(manifest: RoomManifest, role: string): readonly string[] | null {
  return Object.hasOwn(manifest.roles, role) ? manifest.roles[role]?.writes ?? null : [];
}

/**
 * Whether this seat may write the room file at `path` (normalized, room namespace), beyond holding `write_surface`:
 * null when it may, otherwise the sentence the tool hands back. A path is covered by an entry it equals or sits under.
 */
export function denyFsPath(session: StoredSession, me: Member, path: string): string | null {
  const writes = writesOfRole(session.manifest, me.roomRole);
  if (writes === null || writes.some((w) => path === w || path.startsWith(w + "/"))) return null;
  return `your role "${me.roomRole}" writes only ${writes.length > 0 ? writes.join(", ") : "nothing"}; ${path} is outside them.`;
}

/**
 * Whether this seat may write surface items: a role whose `writes` narrows `write_surface` (ADR 0050) writes room
 * files only. Null when it may; the verb itself is `denyVerb`'s to check.
 */
export function denySurfaceWrite(session: StoredSession, me: Member): string | null {
  const writes = writesOfRole(session.manifest, me.roomRole);
  if (writes === null) return null;
  return `your role "${me.roomRole}" writes room files under ${writes.join(", ")} and no surface items.`;
}
