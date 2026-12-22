/** A role's seat cap (ADR 0051): the manifest rule, the team preset's caps, and the join a full role refuses. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ROOM_MEMBER_CEILING, resolveManifest } from "../src/room/manifest.js";
import { roleFull } from "../src/room/members.js";
import { DEV_KEY, Harness } from "./helpers/harness.js";
import { pairUp, type PairedSession } from "./helpers/flows.js";
import { brief } from "./helpers/fixtures.js";

const authored = (seats: unknown) => ({
  room: "r", mode: "swarm", default_role: "builder", creator_role: "lead",
  roles: { lead: { can: ["send", "invite"] }, builder: { can: ["send"], seats } },
});

describe("a role's seats in the manifest", () => {
  it("is kept when set and absent otherwise", () => {
    const m = resolveManifest(authored(2));
    expect(m.roles.builder.seats).toBe(2);
    expect(m.roles.lead).not.toHaveProperty("seats");
  });

  it("is refused below 1, fractional, or past the room's ceiling", () => {
    expect(() => resolveManifest(authored(0))).toThrow();
    expect(() => resolveManifest(authored(1.5))).toThrow();
    expect(() => resolveManifest(authored(5001))).toThrow();
    expect(ROOM_MEMBER_CEILING, "the schema's seats bound is the ceiling").toBe(5000);
  });

  it("caps the team preset's lead and builder at one, and nobody else", () => {
    const m = resolveManifest({ room: "t", preset: "team" });
    expect(Object.fromEntries(Object.entries(m.roles).map(([k, d]) => [k, d.seats ?? null])))
      .toEqual({ lead: 1, reader: null, builder: 1, reviewer: null, verifier: null });
  });

  it("counts only active members of the role", () => {
    const m = resolveManifest(authored(1));
    const at = (roomRole: string, leftAt: number | null) => ({ roomRole, leftAt }) as never;
    expect(roleFull([at("builder", 5)], m, "builder")).toBe(false);
    expect(roleFull([at("builder", null)], m, "builder")).toBe(true);
    expect(roleFull([at("builder", null)], m, "lead")).toBe(false);
  });
});

describe("joining a full role", () => {
  let h: Harness;
  let p: PairedSession;
  beforeEach(async () => {
    h = new Harness();
    p = await pairUp(h, { manifest: { room: "t", preset: "team" }, joinAs: "builder" });
  });
  afterEach(() => h.close());

  it("refuses a second builder with role_full, and shows the caps in the preview", async () => {
    const code = await p.creator.call("bellman_invite", { session_id: p.sessionId, member_id: p.creatorMemberId, role: "builder" });
    expect(code.isError, code.text).toBe(false);
    const third = await h.connect(DEV_KEY.outsider);
    const preview = await third.call("bellman_connect", { join_code: String(code.data.join_code) });
    expect((preview.data.room as { seats: unknown }).seats).toEqual({ lead: 1, builder: 1 });
    const confirmed = await third.call("bellman_confirm", {
      connect_token: String(preview.data.connect_token),
      brief: brief(),
      capabilities: ["read_context", "receive_messages"],
    });
    expect(confirmed.isError).toBe(true);
    expect(confirmed.text).toContain('role_full: the role "builder" holds at most 1 member at once');
  });
});
