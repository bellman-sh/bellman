/**
 * The task board's routes (ADR 0054) over MemoryStore: any seat reads, a signed-in dash session moves a task, and a
 * move is held to bellman_task's rules. Driven directly, as tests/http-files.test.ts.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { resolveIdentity } from "../src/auth.js";
import { MemoryBlobStore } from "../src/files/blobs.js";
import { roomRoutes, type RoomCaller, type RoomRouteDeps } from "../src/http/rooms.js";
import { createTask } from "../src/room/task-ops.js";
import { MemoryStore } from "../src/storage/memory-store.js";
import { member, session } from "./helpers/fixtures.js";
import { DEV_KEY } from "./helpers/harness.js";

const ISSUER = "https://mcp.example.test";
const PANEL = "https://dash.example.test";
const ROOM = "qs_tasks";

let store: MemoryStore;
let deps: RoomRouteDeps;

const caller = async (request: Request): Promise<RoomCaller | null> => {
  const bearer = resolveIdentity(request.headers.get("authorization") ?? undefined);
  if (bearer) return { identity: bearer, via: "bearer" };
  const cookie = /bellman_session=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
  const identity = cookie ? resolveIdentity(`Bearer ${cookie}`) : null;
  return identity ? { identity, via: "cookie" } : null;
};

beforeEach(async () => {
  store = new MemoryStore();
  deps = { store, blobs: new MemoryBlobStore(), caller, panelOrigins: [PANEL] };
  await store.createSession(session({
    id: ROOM, members: [member(), member({ memberId: "m_peer", userId: "u_peer", label: "peer@codenerd", roomRole: "peer_b" })],
  }));
});

interface Opts { method?: string; body?: unknown; bearer?: string; cookie?: string; origin?: string | null }
function call(path: string, o: Opts = {}) {
  const headers: Record<string, string> = {};
  if (o.bearer) headers.authorization = `Bearer ${o.bearer}`;
  else headers.cookie = `__Host-bellman_session=${o.cookie ?? DEV_KEY.jesse}`;
  if (o.origin !== null) headers.origin = o.origin ?? PANEL;
  let body: string | undefined;
  if (o.body !== undefined) { body = JSON.stringify(o.body); headers["content-type"] = "application/json"; }
  return roomRoutes(new Request(`${ISSUER}${path}`, { method: o.method ?? "GET", headers, body }), deps);
}
const T = `/rooms/${ROOM}/tasks`;
const move = (id: string, body: unknown, o: Opts = {}, seat = "m_creator") => call(`${T}/${id}?member_id=${seat}`, { method: "POST", body, ...o });
const json = async (res: Response | undefined) => [res!.status, (await res!.json()) as Record<string, unknown>] as const;

async function make(): Promise<string> {
  const jesse = resolveIdentity(`Bearer ${DEV_KEY.jesse}`)!;
  const r = await createTask(store, jesse, ROOM, "m_creator", { title: "Rate limits", task: "Add them", output: "a PR", done_when: "tests pass" });
  if (!r.ok) throw new Error(r.reason);
  return r.value.task.id;
}

describe("task routes", () => {
  it("lists the room's tasks to any seat in it, in envelopes, and to nobody else", async () => {
    const id = await make();
    const [status, body] = await json(await call(`${T}?member_id=m_peer`, { cookie: DEV_KEY.peer }));
    expect(status).toBe(200);
    expect(body.tasks).toEqual([expect.objectContaining({ id, state: "open", rev: 1, task: expect.objectContaining({ trust: "untrusted" }) })]);
    expect((await call(`${T}?member_id=m_creator`, { bearer: DEV_KEY.jesse }))!.status).toBe(200);
    expect((await call(`${T}?member_id=m_creator`, { cookie: DEV_KEY.peer }))!.status).toBe(404);
    expect((await call(T))!.status).toBe(400);
  });

  it("moves a task from a dash session as a seat of the caller's, through bellman_task's rules", async () => {
    const id = await make();
    const [status, body] = await json(await move(id, { op: "claim" }, { cookie: DEV_KEY.peer }, "m_peer"));
    expect(status).toBe(200);
    expect(body).toMatchObject({ task: { id, state: "claimed", rev: 2 }, overlaps: [] });
    expect(await json(await move(id, { op: "claim" }))).toEqual([409, expect.objectContaining({ error: "conflict" })]);
    expect((await move(id, { op: "done", text: "x" }))!.status).toBe(403);
    expect((await move(id, { op: "done" }, { cookie: DEV_KEY.peer }, "m_peer"))!.status).toBe(400);
    // No seat here holds verify, so nobody drags a card past the gate.
    expect((await move(id, { op: "done", text: "CI green" }, { cookie: DEV_KEY.peer }, "m_peer"))!.status).toBe(200);
    expect(await json(await move(id, { op: "verify", pass: true }))).toEqual([403, expect.objectContaining({ error_description: expect.stringContaining("verify") })]);
    expect(await json(await move(id, { op: "park", rev: 1 }))).toEqual([409, expect.objectContaining({ error: "stale" })]);
    expect(await json(await move(id, { op: "park", text: "on hold" }))).toEqual([200, expect.objectContaining({ task: expect.objectContaining({ state: "parked" }) })]);
  });

  it("refuses a bearer, a missing Origin, another account's seat, an unknown task and a malformed move", async () => {
    const id = await make();
    expect(await json(await move(id, { op: "claim" }, { bearer: DEV_KEY.jesse }))).toEqual([403, expect.objectContaining({ error: "dash_session_required" })]);
    expect((await move(id, { op: "claim" }, { origin: null }))!.status).toBe(403);
    expect((await move(id, { op: "claim" }, { cookie: DEV_KEY.peer }))!.status).toBe(404);
    expect((await move("t-nothere", { op: "claim" }))!.status).toBe(404);
    expect((await move(id, { op: "create" }))!.status).toBe(400);
    expect((await move(id, { op: "claim", owner: "m_peer" }))!.status).toBe(400);
    expect((await call(`${T}/${id}?member_id=m_creator`))!.status).toBe(405);
  });
});
