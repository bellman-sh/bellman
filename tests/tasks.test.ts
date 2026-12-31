/** Tasks (ADR 0052): the overlap rule, and bellman_task's claim, finish and verify in a team room. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newTask, overlapsOf, pathsOverlap, type Task } from "../src/room/tasks.js";
import { DEV_KEY, Harness, type Envelope } from "./helpers/harness.js";
import { pairUp, type PairedSession } from "./helpers/flows.js";
import { brief } from "./helpers/fixtures.js";

const task = (id: string, over: Partial<Task> = {}): Task => ({
  ...(newTask(id, { title: id, task: "t", output: "o", done_when: "d" }) as Task), state: "claimed", ...over,
});

describe("the overlap rule", () => {
  it("matches a path to itself and to anything under it, never a sibling that shares a prefix", () => {
    expect(pathsOverlap(["/src/api"], ["/src/api/rate.ts"])).toEqual(["/src/api"]);
    expect(pathsOverlap(["/src/api/rate.ts"], ["/src/api"])).toEqual(["/src/api/rate.ts"]);
    expect(pathsOverlap(["/src/apix"], ["/src/api"])).toEqual([]);
  });

  it("warns of active tasks on the same repo, and of none that are open, verified, elsewhere or pathless", () => {
    const mine = task("t-aaaaaa", { repo: "acme/app", paths: ["/src/api"] });
    const others = [
      task("t-bbbbbb", { repo: "ACME/app", paths: ["/src/api/rate.ts"] }),
      task("t-cccccc", { repo: "acme/app", paths: ["/src/api"], state: "open" }),
      task("t-dddddd", { repo: "acme/app", paths: ["/src/api"], state: "verified" }),
      task("t-eeeeee", { repo: "acme/other", paths: ["/src/api"] }),
      task("t-ffffff", { repo: null, paths: ["/src/api/x.ts"], state: "done" }),
    ];
    expect(overlapsOf(mine, others).map((o) => o.task.id)).toEqual(["t-bbbbbb", "t-ffffff"]);
    expect(overlapsOf({ ...mine, paths: [] }, others)).toEqual([]);
  });

  it("normalizes a brief's paths, and refuses one that will not", () => {
    expect((newTask("t-aaaaaa", { title: "x", task: "t", output: "o", done_when: "d", paths: ["src//api/", "/src/api"] }) as Task).paths).toEqual(["/src/api"]);
    expect(newTask("t-aaaaaa", { title: "x", task: "t", output: "o", done_when: "d", paths: ["/a/../b"] })).toMatch(/path/);
  });
});

describe("bellman_task in a team room", () => {
  let h: Harness;
  let p: PairedSession;
  beforeEach(async () => {
    h = new Harness();
    p = await pairUp(h, { manifest: { room: "t", preset: "team" }, joinAs: "builder" });
  });
  afterEach(() => h.close());

  const lead = (args: Record<string, unknown>) => p.creator.call("bellman_task", { session_id: p.sessionId, member_id: p.creatorMemberId, ...args });
  const builder = (args: Record<string, unknown>) => p.joiner.call("bellman_task", { session_id: p.sessionId, member_id: p.joinerMemberId, ...args });
  const make = async (title: string, paths: string[]) => {
    const r = await lead({ op: "create", brief: { title, task: "Add rate limiting", output: "a PR", done_when: "tests pass", repo: "acme/app", paths } });
    expect(r.isError, r.text).toBe(false);
    return (r.data.task as { id: string }).id;
  };

  it("runs a task from open to verified, warning of an overlapping claim on the way", async () => {
    const t1 = await make("middleware", ["/src/api"]);
    const t2 = await make("limits", ["/src/api/rate.ts"]);

    const claimed = await builder({ op: "claim", id: t1 });
    expect(claimed.isError, claimed.text).toBe(false);
    expect(claimed.data.overlaps).toEqual([]);
    const body = (claimed.data.task as { task: Envelope<Task> }).task;
    expect(body.trust).toBe("untrusted");
    expect(body.data).toMatchObject({ state: "claimed", owner: { member_id: p.joinerMemberId, name: "builder-2" } });

    const second = await lead({ op: "claim", id: t2 });
    expect(second.isError, second.text).toBe(false);
    expect((second.data.overlaps as { id: string; paths: string[] }[]).map((o) => [o.id, o.paths])).toEqual([[t1, ["/src/api/rate.ts"]]]);

    expect((await lead({ op: "claim", id: t1 })).text).toContain("is claimed by builder-2, not open");
    expect((await lead({ op: "done", id: t1, text: "x" })).text).toContain("only the seat that claimed");
    expect((await builder({ op: "done", id: t1 })).text).toContain("done needs text");
    expect((await builder({ op: "done", id: t1, text: "CI run 42 green" })).isError).toBe(false);

    // The owner cannot verify, and the lead does not hold verify.
    expect((await builder({ op: "verify", id: t1, pass: true })).text).toContain('does not hold the verb "verify"');
    expect((await lead({ op: "verify", id: t1, pass: true })).text).toContain('does not hold the verb "verify"');

    const code = await p.creator.call("bellman_invite", { session_id: p.sessionId, member_id: p.creatorMemberId, role: "verifier" });
    const checker = await h.connect(DEV_KEY.outsider);
    const preview = await checker.call("bellman_connect", { join_code: String(code.data.join_code) });
    const joined = await checker.call("bellman_confirm", { connect_token: String(preview.data.connect_token), brief: brief(), capabilities: ["read_context", "receive_messages"] });
    expect(joined.isError, joined.text).toBe(false);
    const verify = (args: Record<string, unknown>) => checker.call("bellman_task", { session_id: p.sessionId, member_id: String(joined.data.member_id), op: "verify", id: t1, ...args });

    const failed = await verify({ pass: false, text: "no test for the 429 path" });
    expect((failed.data.task as { state: string }).state).toBe("claimed");
    await builder({ op: "done", id: t1, text: "added the 429 test; CI run 43 green" });
    const passed = await verify({ pass: true });
    expect(passed.isError, passed.text).toBe(false);
    expect((passed.data.task as { task: Envelope<Task> }).task.data).toMatchObject({ state: "verified", verified_by: { member_id: String(joined.data.member_id) } });

    const listed = await builder({ op: "list" });
    expect((listed.data.tasks as { id: string; state: string }[]).map((t) => [t.id, t.state]).sort()).toEqual([[t1, "verified"], [t2, "claimed"]].sort());
  });

  it("lets only an unnarrowed write_surface seat create, and validates the brief", async () => {
    expect((await builder({ op: "create", brief: { title: "x", task: "t", output: "o", done_when: "d" } })).text).toContain("no surface items");
    expect((await lead({ op: "create", brief: { title: "x" } })).text).toContain("create needs brief");
  });

  it("keeps /tasks/ out of bellman_fs, and lets a seat release what it claimed", async () => {
    const id = await make("x", []);
    const fs = await p.creator.call("bellman_fs", { session_id: p.sessionId, member_id: p.creatorMemberId, op: "write", path: `/tasks/${id}.json`, content: "{}" });
    expect(fs.text).toContain("/tasks/ is written by bellman_task");
    await builder({ op: "claim", id });
    expect(((await builder({ op: "release", id })).data.task as { state: string }).state).toBe("open");
    expect((await lead({ op: "claim", id: "t-nothere" })).text).toContain("no such task");
  });

  it("parks a claimed task for the seat that keeps the plan, and only that seat puts it back", async () => {
    const id = await make("x", []);
    await builder({ op: "claim", id });
    expect((await builder({ op: "park", id })).text).toContain("no surface items");
    const parked = await lead({ op: "park", id, text: "waiting on legal" });
    expect(parked.isError, parked.text).toBe(false);
    expect((parked.data.task as { task: Envelope<Task> }).task.data).toMatchObject({ state: "parked", owner: null, note: "waiting on legal" });

    // The seat that was working on it is told, not overruled in silence.
    expect((await builder({ op: "done", id, text: "finished" })).text).toContain("only the seat that claimed");
    expect((await builder({ op: "claim", id })).text).toContain("is parked, not open");
    expect((await lead({ op: "park", id })).text).toContain("is parked");
    expect((await builder({ op: "release", id })).text).toContain("no surface items");
    expect((await lead({ op: "release", id })).data.task).toMatchObject({ state: "open", task: { data: { note: null } } });
  });

  it("refuses a move about a revision the task has left, and takes one about the revision it is at", async () => {
    const id = await make("x", []);
    const claimed = await builder({ op: "claim", id, rev: 1 });
    expect(claimed.isError, claimed.text).toBe(false);
    const { rev } = claimed.data.task as { rev: number };
    await lead({ op: "park", id, rev });
    await lead({ op: "release", id });
    expect((await builder({ op: "claim", id, rev: 1 })).text).toContain("stale");
    expect((await builder({ op: "claim", id })).isError).toBe(false);
    // The same seat holds it again, and what it did under the first claim is not this one's result.
    expect((await builder({ op: "done", id, text: "from before", rev })).text).toContain("stale");
  });

  it("gives one of two racing claims the task and the other stale", async () => {
    const id = await make("race", []);
    const [a, b] = await Promise.all([builder({ op: "claim", id }), lead({ op: "claim", id })]);
    const outcomes = [a, b].map((r) => (r.isError ? r.text : "ok"));
    expect(outcomes.filter((o) => o === "ok")).toHaveLength(1);
    expect(outcomes.find((o) => o !== "ok")).toMatch(/stale|not open/);
  });
});
