/**
 * Program seats over HTTP (ADR 0055): a program that is not an agent holds one seat in one private room.
 *
 *   POST   /rooms/:id/programs            { name, role? }                         201, the seat and its key, shown once
 *   DELETE /rooms/:id/programs/:member                                            204, the seat leaves and its key ends
 *   POST   /rooms/:id/messages            { text, to?, ref_id?, idempotency_key? } 201, the program posts
 *   GET    /rooms/:id/messages?after=&wait=                                       200, what the others wrote, long-polled
 *
 * The first two are the account's, by bearer or cookie. The last two take a program key and nothing else, and a program
 * key opens nothing else. Runtime-free, as rooms.ts: web Request in, Response out.
 */
import { z } from "zod";
import { corsHeaders, csrfRefusal } from "../oauth/browser.js";
import { untrusted } from "../projections.js";
import { MAX_ADDRESSEES } from "../room/member-names.js";
import {
  PROGRAM_WAIT_SECONDS, addProgram, postAsProgram, programFor, readAsProgram, removeProgram, type Program,
} from "../room/programs.js";
import type { RoomResult } from "../room/rooms.js";
import { SUSPENDED } from "../suspension.js";
import type { SessionEvent } from "../types.js";
import { STATUS, json, lengthRefusal, methodNotAllowed, problem, type RoomRouteDeps } from "./rooms.js";

const PROGRAMS = /^\/rooms\/([^/]+)\/programs(?:\/([^/]+))?$/;
const MESSAGES = /^\/rooms\/([^/]+)\/messages$/;

const MAX_PROGRAM_BYTES = 1024;
/** Room for a message at `MAX_PAYLOAD_CHARS` in any script; the operation holds it to the limit in characters. */
const MAX_MESSAGE_BYTES = 256 * 1024;

const AddShape = z.strictObject({
  name: z.string().trim().min(1).max(64).regex(/^[^\p{Cc}]+$/u),
  role: z.string().min(1).max(64).optional(),
});
const MessageShape = z.strictObject({
  text: z.string().min(1),
  to: z.array(z.string().min(1).max(64)).min(1).max(MAX_ADDRESSEES).optional(),
  ref_id: z.string().regex(/^[1-9]\d{0,15}$/).optional(),
  idempotency_key: z.string().min(8).max(80).optional(),
});

const refused = (out: Extract<RoomResult<unknown>, { ok: false }>, origin: string | undefined): Response => {
  const res = problem(STATUS[out.code], out.code, out.reason, origin);
  if (out.retryAfter !== undefined) res.headers.set("retry-after", String(out.retryAfter));
  return res;
};

/** The words of a message whatever its sender's payload looks like: its `text`, or the whole payload as JSON. */
const textOf = (payload: unknown): string => {
  const text = (payload as { text?: unknown } | null)?.text;
  return typeof text === "string" ? text : JSON.stringify(payload);
};

/** Dispatch one program route, or undefined when `path` is not one. */
export async function programRoutes(request: Request, url: URL, path: string, origin: string | undefined, deps: RoomRouteDeps): Promise<Response | undefined> {
  const programs = PROGRAMS.exec(path);
  if (programs) return manage(request, programs[1], programs[2], origin, deps);
  const messages = MESSAGES.exec(path);
  if (!messages) return undefined;
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed("GET, POST", origin);

  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "";
  const program = await programFor(deps.store, messages[1], bearer);
  if (!program) return problem(401, "unauthorized", "send this room's program key as a bearer token; a key ends when its seat leaves the room", origin);
  // The suspension gate ahead of these routes reads an account's credential, which this is not, so it is asked here.
  if (await deps.store.isSuspended(program.me.userId)) return problem(403, "suspended", SUSPENDED, origin);
  return request.method === "POST" ? post(request, program, origin, deps) : read(url, program, origin, deps);
}

async function manage(request: Request, sessionId: string, memberId: string | undefined, origin: string | undefined, deps: RoomRouteDeps): Promise<Response> {
  const allowed = memberId === undefined ? "POST" : "DELETE";
  if (request.method !== allowed) return methodNotAllowed(allowed, origin);
  const who = await deps.caller(request);
  if (!who) return problem(401, "unauthorized", "sign in, or send a bearer token", origin);
  const csrf = csrfRefusal(request, who.via, origin);
  if (csrf) return csrf;

  if (memberId !== undefined) {
    const out = await removeProgram(deps.store, who.identity, sessionId, memberId);
    return out.ok ? new Response(null, { status: 204, headers: corsHeaders(origin) }) : refused(out, origin);
  }
  const tooLong = lengthRefusal(request, MAX_PROGRAM_BYTES, "a program request", origin);
  if (tooLong) return tooLong;
  const body = AddShape.safeParse(await request.json().catch(() => null));
  if (!body.success) return problem(400, "invalid_request", 'send {"name": the program, 1 to 64 characters, "role": optional, the role to seat it in}', origin);
  const out = await addProgram(deps.store, who.identity, sessionId, body.data);
  if (!out.ok) return refused(out, origin);
  const { key, memberId: seat, name, role } = out.value;
  return json(201, { key, member_id: seat, name, role, messages_url: `${new URL(request.url).origin}/rooms/${sessionId}/messages` }, origin);
}

async function post(request: Request, program: Program, origin: string | undefined, deps: RoomRouteDeps): Promise<Response> {
  const tooLong = lengthRefusal(request, MAX_MESSAGE_BYTES, "a message", origin);
  if (tooLong) return tooLong;
  const body = MessageShape.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return problem(400, "invalid_request", 'send {"text": "...", "to": optional seat names, "ref_id": optional cursor answered, as a string, "idempotency_key": optional, 8 to 80 characters}', origin);
  }
  const { text, to, ref_id: refId, idempotency_key: idempotencyKey } = body.data;
  const out = await postAsProgram(deps.store, program, { text, to, refId, idempotencyKey });
  if (!out.ok) return refused(out, origin);
  return json(out.value.replayed ? 200 : 201, { cursor: out.value.cursor, room_members: out.value.listeners, replayed: out.value.replayed }, origin);
}

/** A whole number in the query, or undefined when absent, or null when it is anything else or past `max`. */
function whole(url: URL, name: string, max: number): number | undefined | null {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  return /^\d{1,16}$/.test(raw) && Number(raw) <= max ? Number(raw) : null;
}

async function read(url: URL, program: Program, origin: string | undefined, deps: RoomRouteDeps): Promise<Response> {
  const after = whole(url, "after", Number.MAX_SAFE_INTEGER);
  const wait = whole(url, "wait", PROGRAM_WAIT_SECONDS);
  if (after === null || wait === null) {
    return problem(400, "invalid_request", `after is a cursor and wait is 0 to ${PROGRAM_WAIT_SECONDS} seconds, both whole numbers`, origin);
  }
  const out = await readAsProgram(deps.store, program, after, wait ?? 0);
  if (out.status === "removed") return problem(401, "unauthorized", "this program's seat has left the room, so its key has ended", origin);
  // A seat is named by its seat name and never its label, which for most accounts is an email address.
  const message = (e: SessionEvent) => {
    const from = out.names.get(e.fromMemberId) ?? "";
    return untrusted({ memberId: e.fromMemberId, label: from }, {
      cursor: e.cursor, type: e.type, from, text: textOf(e.payload), payload: e.payload, ref_id: e.refId, at: new Date(e.at).toISOString(),
    });
  };
  return json(200, { messages: out.events.map(message), cursor: out.cursor, more: out.more, session_status: out.status }, origin);
}
