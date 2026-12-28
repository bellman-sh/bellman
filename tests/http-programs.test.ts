/** Program seats over HTTP (ADR 0055): the key opens two operations in one room, and ends with its seat. */
import { beforeEach, describe, expect, it } from "vitest";
import { resolveIdentity } from "../src/auth.js";
import { MemoryBlobStore } from "../src/files/blobs.js";
import { roomRoutes, type RoomCaller, type RoomRouteDeps } from "../src/http/rooms.js";
import { seatVictims } from "../src/room/members.js";
import { seatedMembers } from "../src/room/rooms.js";
import { MemoryStore } from "../src/storage/memory-store.js";
import { member, roomManifest, session } from "./helpers/fixtures.js";
import { DEV_KEY } from "./helpers/harness.js";

const HOST = "https://mcp.example.test";
const ROOM = "qs_game";
let store: MemoryStore;
let deps: RoomRouteDeps;

const caller = async (request: Request): Promise<RoomCaller | null> => {
  const identity = resolveIdentity(request.headers.get("authorization") ?? undefined);
  if (identity) return { identity, via: "bearer" };
  const cookie = /session=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
  const who = cookie ? resolveIdentity(`Bearer ${cookie}`) : null;
  return who ? { identity: who, via: "cookie" } : null;
};

const swarm = roomManifest({ mode: "swarm" });

beforeEach(async () => {
  store = new MemoryStore();
  deps = { store, blobs: new MemoryBlobStore(), caller, panelOrigins: [] };
  await store.createSession(session({ id: ROOM, manifest: swarm, members: [member()] }));
});

async function call(method: string, path: string, bearer: string, body?: unknown) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const res = (await roomRoutes(new Request(`${HOST}/rooms/${path}`, {
    method, body: text,
    headers: { authorization: `Bearer ${bearer}`, ...(text ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) } : {}) },
  }), deps))!;
  const answer = res.status === 204 ? {} : (await res.json()) as Record<string, any>;
  return { status: res.status, body: answer, headers: res.headers };
}
const add = async (room = ROOM) => (await call("POST", `${room}/programs`, DEV_KEY.jesse, { name: "Per Gram" })).body as { key: string; member_id: string; name: string; messages_url: string };
const reply = (payload: unknown, over: Record<string, unknown> = {}) => store.appendEvent(ROOM, {
  type: "message", fromMemberId: "m_creator", fromUserId: "u_jesse", fromLabel: "jesse@codenerd", payload, refId: null, ...over,
});

describe("adding a program", () => {
  it("seats it, hands back the key once, and keeps only a hash that no roster or event shows", async () => {
    const seat = await add();
    expect(seat.key).toMatch(/^bprog_m_\w+_[0-9a-f]{64}$/);
    expect(seat.messages_url).toBe(`${HOST}/rooms/${ROOM}/messages`);
    const kept = (await store.getMember(ROOM, seat.member_id))!.programKeyHash!;
    expect(seat.key).not.toContain(kept);
    const detail = await call("GET", ROOM, DEV_KEY.jesse);
    const shown = JSON.stringify([detail.body, await store.eventsAfter(ROOM, 0)]);
    expect(shown).toContain('"program":true');
    expect(shown).not.toContain(kept);
    expect(shown).not.toContain("programKeyHash");
  });

  it("is refused to a stranger, a seat without invite, a cookie from no known origin, a public room and a bad body", async () => {
    expect((await call("POST", `${ROOM}/programs`, DEV_KEY.outsider, { name: "x" })).status).toBe(404);
    await store.createSession(session({ id: "qs_no", manifest: { ...swarm, roles: { peer_a: { ...swarm.roles.peer_a!, can: ["send"] } }, defaultRole: "peer_a" }, members: [member({ roomRole: "peer_a" })] }));
    expect((await call("POST", "qs_no/programs", DEV_KEY.jesse, { name: "x" })).status).toBe(403);
    await store.createSession(session({ id: "qs_pub", manifest: { ...swarm, public: true }, members: [member()] }));
    expect((await call("POST", "qs_pub/programs", DEV_KEY.jesse, { name: "x" })).status).toBe(409);
    expect((await call("POST", `${ROOM}/programs`, DEV_KEY.jesse, { name: "" })).status).toBe(400);
    expect((await call("POST", `${ROOM}/programs`, DEV_KEY.jesse, { name: "x", role: "nope" })).status).toBe(400);
    const cross = await roomRoutes(new Request(`${HOST}/rooms/${ROOM}/programs`, {
      method: "POST", body: '{"name":"x"}', headers: { cookie: `session=${DEV_KEY.jesse}`, origin: "https://evil.test", "content-length": "12" },
    }), deps);
    expect(cross!.status).toBe(403);
  });

  it("holds its seat however quiet it is, and counts it", async () => {
    const quiet = { ...member({ memberId: "m_p", lastSeenAt: 0 }), programKeyHash: "h" };
    const dead = member({ memberId: "m_dead", lastSeenAt: 1 });
    expect(seatVictims([quiet, dead], 2, Date.now())!.map((m) => m.memberId)).toEqual(["m_dead"]);
    expect(seatedMembers({ members: [quiet, dead] } as never).map((m) => m.memberId)).toEqual(["m_p"]);
  });
});

describe("the key", () => {
  it("opens nothing but its own room's messages", async () => {
    const { key } = await add();
    await store.createSession(session({ id: "qs_other", manifest: swarm, members: [member()] }));
    const other = await add("qs_other");
    for (const [method, path, bearer] of [
      ["GET", ROOM, key], ["GET", `${ROOM}/events`, key], ["GET", `${ROOM}/surface`, key], ["POST", `${ROOM}/programs`, key],
      ["GET", "qs_other/messages", key], ["GET", `${ROOM}/messages`, other.key], ["GET", `${ROOM}/messages`, `${key.slice(0, -1)}${key.endsWith("0") ? "1" : "0"}`],
      ["GET", `${ROOM}/messages`, DEV_KEY.jesse], ["GET", "qs_none/messages", key],
    ]) expect((await call(method, path, bearer, method === "POST" ? { name: "x" } : undefined)).status, `${method} ${path}`).toBe(401);
    expect(resolveIdentity(`Bearer ${key}`)).toBeNull();
  });

  it("ends when the program is removed, by its account alone, or its seat leaves any other way", async () => {
    const seat = await add();
    expect((await call("DELETE", `${ROOM}/programs/${seat.member_id}`, DEV_KEY.outsider)).status).toBe(404);
    expect((await call("DELETE", `${ROOM}/programs/m_creator`, DEV_KEY.jesse)).status).toBe(404);
    expect((await call("GET", `${ROOM}/messages`, seat.key)).status).toBe(200);
    expect((await call("DELETE", `${ROOM}/programs/${seat.member_id}`, DEV_KEY.jesse)).status).toBe(204);
    expect((await call("GET", `${ROOM}/messages`, seat.key)).status).toBe(401);
    expect((await call("POST", `${ROOM}/messages`, seat.key, { text: "hi" })).status).toBe(401);
  });

  it("ends a read that was waiting when the seat was taken away", async () => {
    const seat = await add();
    const { cursor } = (await call("GET", `${ROOM}/messages`, seat.key)).body;
    const waiting = call("GET", `${ROOM}/messages?after=${cursor}&wait=5`, seat.key);
    await new Promise((r) => setTimeout(r, 20));
    await call("DELETE", `${ROOM}/programs/${seat.member_id}`, DEV_KEY.jesse);
    expect((await waiting).status).toBe(401);
  });

  it("is refused while its account is suspended", async () => {
    const { key } = await add();
    await store.suspend("u_jesse", { at: Date.now(), by: "u_op", reason: "x" } as never);
    expect((await call("GET", `${ROOM}/messages`, key)).status).toBe(403);
  });
});

describe("messages", () => {
  it("posts to the room, and reads the answer with what it answers and no account label", async () => {
    const { key, member_id } = await add();
    const sent = await call("POST", `${ROOM}/messages`, key, { text: "How do I craft rope?" });
    expect(sent.status).toBe(201);
    expect(await store.eventAt(ROOM, sent.body.cursor)).toMatchObject({ type: "message", fromMemberId: member_id, payload: { text: "How do I craft rope?" } });

    const waiting = call("GET", `${ROOM}/messages?after=${sent.body.cursor}&wait=5`, key);
    await new Promise((r) => setTimeout(r, 20));
    await reply({ text: "Three vines." }, { refId: String(sent.body.cursor) });
    const got = await waiting;
    expect(got.body).toMatchObject({
      more: false, session_status: "active", cursor: sent.body.cursor + 1,
      messages: [{ trust: "untrusted", data: { type: "message", text: "Three vines.", ref_id: String(sent.body.cursor) } }],
    });
    expect(JSON.stringify(got.body)).not.toContain("jesse@codenerd");
  });

  it("starts a reader at the end of the log, skips its own and every other kind of event, and moves past them", async () => {
    const { key } = await add();
    await reply({ text: "old" });
    const start = (await call("GET", `${ROOM}/messages`, key)).body;
    expect(start.messages).toEqual([]);
    await call("POST", `${ROOM}/messages`, key, { text: "mine" });
    await reply({ goal: "secret" }, { type: "brief_update" });
    await reply({ answer: 4 });
    const got = (await call("GET", `${ROOM}/messages?after=${start.cursor}`, key)).body;
    expect(got.messages.map((m: any) => m.data.text)).toEqual(['{"answer":4}']);
    expect(got.cursor).toBe(start.cursor + 3);
  });

  it("posts once for one idempotency key, and refuses the key for other words", async () => {
    const { key } = await add();
    const first = await call("POST", `${ROOM}/messages`, key, { text: "a", idempotency_key: "press-0001" });
    const again = await call("POST", `${ROOM}/messages`, key, { text: "a", idempotency_key: "press-0001" });
    expect([again.status, again.body.cursor, again.body.replayed]).toEqual([200, first.body.cursor, true]);
    expect((await call("POST", `${ROOM}/messages`, key, { text: "b", idempotency_key: "press-0001" })).status).toBe(409);
  });

  it("addresses a seat by name, and holds to the minute's limit with Retry-After", async () => {
    const { key } = await add();
    const name = (await call("GET", ROOM, DEV_KEY.jesse)).body.members[0].name;
    const to = await call("POST", `${ROOM}/messages`, key, { text: "x", to: [name] });
    expect((await store.eventAt(ROOM, to.body.cursor))!.toMemberIds).toEqual(["m_creator"]);
    expect((await call("POST", `${ROOM}/messages`, key, { text: "x", to: ["nobody-9"] })).status).toBe(400);
    let last = to;
    for (let i = 0; i < 30; i++) last = await call("POST", `${ROOM}/messages`, key, { text: "x" });
    expect(last.status).toBe(429);
    expect(Number(last.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("refuses a bad body, a bad query, a message past the limit, and a frozen room's post but not its read", async () => {
    const { key } = await add();
    for (const body of [{}, { text: "" }, { text: "x", type: "action_request" }, { text: "x", ref_id: "007" }]) {
      expect((await call("POST", `${ROOM}/messages`, key, body)).status).toBe(400);
    }
    for (const q of ["after=-1", "after=x", "after=0&wait=26"]) expect((await call("GET", `${ROOM}/messages?${q}`, key)).status).toBe(400);
    expect((await call("POST", `${ROOM}/messages`, key, { text: "x".repeat(100_000) })).status).toBe(413);
    await store.freezeSession(ROOM, Date.now());
    expect((await call("POST", `${ROOM}/messages`, key, { text: "x" })).status).toBe(409);
    expect((await call("GET", `${ROOM}/messages?after=0`, key)).body.session_status).toBe("frozen");
  });
});
