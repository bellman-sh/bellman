/** A role's `writes` (ADR 0050): the manifest rule, the team preset's paths, and the gate on room files and surface items. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ManifestError, resolveManifest } from "../src/room/manifest.js";
import { DEV_KEY, Harness } from "./helpers/harness.js";
import { card, pairUp, type PairedSession } from "./helpers/flows.js";

const authored = (writes: unknown, can: string[] = ["send", "write_surface"]) => ({
  room: "r", mode: "swarm", default_role: "builder", creator_role: "lead",
  roles: { lead: { can: ["send", "invite", "write_surface"] }, builder: { can, writes } },
});

describe("a role's writes in the manifest", () => {
  it("is stored normalized and deduplicated, and absent on a role that sets none", () => {
    const m = resolveManifest(authored(["/work/", "//work", "/PROGRESS.md"]));
    expect(m.roles.builder.writes).toEqual(["/work", "/PROGRESS.md"]);
    expect(m.roles.lead).not.toHaveProperty("writes");
  });

  it("is refused without write_surface, at /, outside room files, or malformed", () => {
    expect(() => resolveManifest(authored(["/work"], ["send"]))).toThrow('role "builder" sets writes but does not hold the verb "write_surface"');
    expect(() => resolveManifest(authored(["/"]))).toThrow(/every room file/);
    expect(() => resolveManifest(authored(["/members/me/x"]))).toThrow(/room files, not/);
    expect(() => resolveManifest(authored(["/.bellman/room.md"]))).toThrow(/room files, not/);
    expect(() => resolveManifest(authored(["work"]))).toThrow(ManifestError);
    expect(() => resolveManifest(authored(["/a/../b"]))).toThrow(ManifestError);
    expect(() => resolveManifest(authored([]))).toThrow();
  });

  it("gives the team preset's builder and verifier their paths, and the lead none", () => {
    const m = resolveManifest({ room: "t", preset: "team" });
    expect(m.roles.builder.writes).toEqual(["/PROGRESS.md", "/work"]);
    expect(m.roles.verifier.writes).toEqual(["/evidence"]);
    expect(m.roles.lead.writes).toBeUndefined();
    expect(m.roles.reader.can).not.toContain("write_surface");
  });
});

describe("the gate on a narrowed seat", () => {
  let h: Harness;
  let p: PairedSession;
  beforeEach(async () => {
    h = new Harness();
    p = await pairUp(h, { manifest: { room: "t", preset: "team" }, joinAs: "builder" });
  });
  afterEach(() => h.close());

  const fsAs = (who: "creator" | "joiner", path: string) => (who === "creator" ? p.creator : p.joiner).call("bellman_fs", {
    session_id: p.sessionId, member_id: who === "creator" ? p.creatorMemberId : p.joinerMemberId, op: "write", path, content: "x",
  });

  it("writes room files at and under its paths, and nothing else", async () => {
    expect((await fsAs("joiner", "/PROGRESS.md")).isError).toBe(false);
    expect((await fsAs("joiner", "/work/notes.md")).isError).toBe(false);
    const outside = await fsAs("joiner", "/PLAN.md");
    expect(outside.isError).toBe(true);
    expect(outside.text).toContain('your role "builder" writes only /PROGRESS.md, /work; /PLAN.md is outside them.');
    // A sibling that shares a prefix is not under it.
    expect((await fsAs("joiner", "/workshop.md")).isError).toBe(true);
  });

  it("leaves an unnarrowed seat writing every room file", async () => {
    expect((await fsAs("creator", "/PLAN.md")).isError).toBe(false);
    expect((await fsAs("creator", "/work/x.md")).isError).toBe(false);
  });

  it("refuses the narrowed seat a surface item, and lets the lead write one", async () => {
    const send = (who: "creator" | "joiner") => (who === "creator" ? p.creator : p.joiner).call("bellman_send", {
      session_id: p.sessionId, member_id: who === "creator" ? p.creatorMemberId : p.joinerMemberId, type: "surface", payload: card(),
    });
    const refused = await send("joiner");
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("no surface items");
    expect((await send("creator")).isError, (await send("creator")).text).toBe(false);
  });

  it("shows a joiner each narrowed seat's paths inside the untrusted envelope", async () => {
    const code = await p.creator.call("bellman_invite", { session_id: p.sessionId, member_id: p.creatorMemberId, role: "verifier" });
    const third = await h.connect(DEV_KEY.outsider);
    const preview = await third.call("bellman_connect", { join_code: String(code.data.join_code) });
    const room = preview.data.room as { text: { data: { writes: Record<string, string[]> } } };
    expect(room.text.data.writes).toEqual({ builder: ["/PROGRESS.md", "/work"], verifier: ["/evidence"] });
  });
});
