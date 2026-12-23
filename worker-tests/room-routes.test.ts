/**
 * The Worker's dispatch for the room routes (#184): `/rooms` with no trailing
 * slash must reach src/http/rooms.ts, which the blob routes' prefix test did
 * not admit. One request through the real fetch handler proves the condition.
 *
 * Reached the way blobs-route.test.ts reaches the Worker: `worker.fetch` with the
 * pool's `env`, and the key vitest.config.ts binds (`qk_ws_test`, u_jesse). The
 * isolate is fresh, so that identity has made no room and the list is empty.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { env, reset, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { newBlobId } from "../src/files/blobs.js";
import { R2BlobStore } from "../src/workerd/blobs-r2.js";
import { DurableObjectStore } from "../src/workerd/store-do.js";
import type { RegistryDO } from "../src/workerd/registry-do.js";
import worker from "../src/workerd/worker.js";
import { text } from "../tests/helpers/blob-bytes.js";
import { member, session } from "../tests/helpers/fixtures.js";

const ORIGIN = "https://mcp.example.test";
const KEY = "qk_ws_test";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const workerEnv = env as unknown as Parameters<typeof worker.fetch>[1];
const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`${ORIGIN}${path}`, init), workerEnv, ctx);

afterEach(async () => {
  await reset();
  await abortAllDurableObjects();
});

describe("GET /rooms through the Worker", () => {
  it("reaches the room routes module with no trailing slash", async () => {
    const res = await call("/rooms", { headers: { authorization: `Bearer ${KEY}` } });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ rooms: [], truncated: false, viewer: "member" });
  });
});

/** Program seats (ADR 0055) over the real objects: the key reaches its route through the Worker's gate, and no other. */
describe("a program's key through the Worker", () => {
  it("posts, wakes a waiting read, opens no tool or other route, and ends with its seat", async () => {
    const store = new DurableObjectStore(env as never);
    await store.createSession(session({ id: "qs_prog", manifest: { ...session().manifest, mode: "swarm" }, members: [member()] }));
    const send = (method: string, path: string, key: string, body?: unknown) => {
      const text = body === undefined ? undefined : JSON.stringify(body);
      return call(path, { method, body: text, headers: { authorization: `Bearer ${key}`, ...(text ? { "content-type": "application/json", "content-length": String(text.length) } : {}) } });
    };
    const made = await send("POST", "/rooms/qs_prog/programs", KEY, { name: "Per Gram" });
    expect(made.status, await made.clone().text()).toBe(201);
    const { key, member_id } = (await made.json()) as { key: string; member_id: string };

    const sent = await send("POST", "/rooms/qs_prog/messages", key, { text: "hello" });
    expect(sent.status, await sent.clone().text()).toBe(201);
    const { cursor } = (await sent.json()) as { cursor: number };
    const waiting = send("GET", `/rooms/qs_prog/messages?after=${cursor}&wait=10`, key);
    await store.appendEvent("qs_prog", { type: "message", fromMemberId: "m_creator", fromUserId: "u_jesse", fromLabel: "j", payload: { text: "hi" }, refId: String(cursor) });
    expect(await (await waiting).json()).toMatchObject({ messages: [{ data: { text: "hi", ref_id: String(cursor) } }] });

    expect((await send("POST", "/mcp", key, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bellman_rooms", arguments: {} } })).status).toBe(401);
    expect((await send("GET", "/me/rooms", key)).status).toBe(401);
    expect((await send("DELETE", `/rooms/qs_prog/programs/${member_id}`, KEY)).status).toBe(204);
    expect((await send("GET", "/rooms/qs_prog/messages", key)).status).toBe(401);
  });
});

/**
 * The admin's reads and the delete (#65) over the real objects: the org index in the registry, the
 * schedule on the room, and the purge on its alarm, reached through the Worker's own dispatch. KEY is
 * u_jesse, the team plan's admin for org_codenerd, and the room is one u_peer created and sat in, so the
 * admin holds no seat in it.
 */
describe("an org admin's reads and delete on demand, through the Worker (#65)", () => {
  const ROOM = "qs_worker_org";
  const bearer = { authorization: `Bearer ${KEY}` };
  const peerSeat = () => member({ memberId: "m_peer", userId: "u_peer", label: "peer@codenerd", roomRole: "peer_b" });

  async function closedOrgRoom() {
    const store = new DurableObjectStore(env as never);
    await store.createSession(session({
      id: ROOM, createdBy: "u_peer", closed: true, closedAt: Date.now(), joinCodes: {}, members: [peerSeat()],
    }));
    return store;
  }
  const orgRows = () =>
    runInDurableObject(env.REGISTRY.get(env.REGISTRY.idFromName("registry")), async (_i: RegistryDO, state) =>
      [...(await state.storage.list({ prefix: "uo:" })).keys()]);

  it("lists the room for the org's admin through the registry's index, and reads it with no seat", async () => {
    await closedOrgRoom();

    const list = await call("/rooms?as=admin", { headers: bearer });
    expect(list.status, await list.clone().text()).toBe(200);
    expect(await list.json()).toMatchObject({ viewer: "admin", truncated: false, rooms: [{ id: ROOM, status: "closed" }] });

    const detail = await call(`/rooms/${ROOM}`, { headers: bearer });
    expect(detail.status, await detail.clone().text()).toBe(200);
    expect(await detail.json()).toMatchObject({ viewer: "admin", my_handles: [], preview: { your_role: null } });
  });

  it("deletes it on the admin's word: 202, then the purge, and then it is gone from the read, the list and the org index", async () => {
    await closedOrgRoom();
    expect(await orgRows(), "indexed for the org before").toEqual([`uo:org_codenerd:${ROOM}`]);

    const res = await call(`/rooms/${ROOM}`, { method: "DELETE", headers: bearer });
    expect(res.status, await res.clone().text()).toBe(202);

    // The room's own alarm does the work, so the read is polled until it has.
    await vi.waitFor(async () => expect((await call(`/rooms/${ROOM}`, { headers: bearer })).status).toBe(404), { timeout: 5_000 });
    const list = await call("/rooms?as=admin", { headers: bearer });
    expect(await list.json()).toMatchObject({ rooms: [] });
    expect(await orgRows()).toEqual([]);
    expect((await new DurableObjectStore(env as never).auditForOrg("org_codenerd", 20)).map((a) => a.action))
      .toEqual(["room_deleted", "room_purged"]);
  });

  it("answers an admin of another org 404 for the read and the delete, and the room stays", async () => {
    await closedOrgRoom();
    const store = new DurableObjectStore(env as never);
    // KEY is u_jesse for org_codenerd; the stranger here is the same key against a room of no org of its own.
    await store.createSession(session({
      id: "qs_worker_other", createdBy: "u_other", closed: true, closedAt: Date.now(), joinCodes: {},
      members: [member({ memberId: "m_other", userId: "u_other", label: "other@elsewhere", orgId: "org_elsewhere" })],
    }));
    expect((await call("/rooms/qs_worker_other", { headers: bearer })).status).toBe(404);
    expect((await call("/rooms/qs_worker_other", { method: "DELETE", headers: bearer })).status).toBe(404);
    expect(await store.getSession("qs_worker_other")).toMatchObject({ closed: true });
  });

  // The download door (#65, D4): the bytes come out of the real bucket for an admin that holds no seat, under the
  // headers a member is given, and an open room's or another org's come out for no one.
  it("serves the org's admin a file of the closed room from the real bucket, and an open room's or another org's none", async () => {
    const store = await closedOrgRoom();
    await store.createSession(session({ id: "qs_worker_open", createdBy: "u_peer", joinCodes: {}, members: [peerSeat()] }));
    await store.createSession(session({
      id: "qs_worker_other", createdBy: "u_other", closed: true, closedAt: Date.now(), joinCodes: {},
      members: [member({ memberId: "m_other", userId: "u_other", label: "other@elsewhere", orgId: "org_elsewhere" })],
    }));
    const bucket = new R2BlobStore((env as unknown as { BLOBS: R2Bucket }).BLOBS);
    const put = async (room: string) => {
      const id = newBlobId();
      const bytes = text("the plan");
      await bucket.put(room, id, bytes.buffer, { bytes: bytes.byteLength, type: "text/plain", name: "plan.txt", by: "m_peer", at: Date.now() });
      return id;
    };
    const [closed, open, other] = [await put(ROOM), await put("qs_worker_open"), await put("qs_worker_other")];

    const served = await call(`/rooms/${ROOM}/blobs/${closed}`, { headers: bearer });
    expect(served.status, await served.clone().text()).toBe(200);
    expect(served.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''plan.txt");
    expect(served.headers.get("content-security-policy")).toBe("sandbox");
    expect(await served.text()).toBe("the plan");
    expect((await call(`/rooms/qs_worker_open/blobs/${open}`, { headers: bearer })).status).toBe(404);
    expect((await call(`/rooms/qs_worker_other/blobs/${other}`, { headers: bearer })).status).toBe(404);
  });
});
