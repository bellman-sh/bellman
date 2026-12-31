/**
 * The task board's routes for the dash (ADR 0054). Reads take any seat of the caller's still in the room, bearer or
 * cookie; a move is a person's, from a signed-in dash session, and passes the Origin check, as a room file write does.
 * Every move runs `moveTask`, so a card a person drags is held to the rules an agent's `bellman_task` call is.
 *
 *   GET  /rooms/:id/tasks?member_id=                 every task in the room
 *   POST /rooms/:id/tasks/:task?member_id=  { op: claim | release | done | verify | park, text?, pass?, rev? }   one move
 *
 * Runtime-free, as rooms.ts: web Request in, Response out.
 */
import { z } from "zod";
import { csrfRefusal } from "../oauth/browser.js";
import { movedView, taskView } from "../projections.js";
import { findMember } from "../room/rooms.js";
import { TASK_MOVES, listTasks, moveTask } from "../room/task-ops.js";
import { STATUS, adminWriteRefusal, json, lengthRefusal, methodNotAllowed, problem, type RoomRouteDeps } from "./rooms.js";

const TASKS = /^\/rooms\/([^/]+)\/tasks(?:\/([^/]+))?$/;

// ponytail: 16,000 bytes, not tuned: 2,000 characters of evidence at their widest in JSON, and the object around them.
const MAX_TASK_MOVE_BYTES = 16_000;

const NOT_FOUND = "no such room, or no member of yours in it";

const MoveShape = z.strictObject({ op: z.enum(TASK_MOVES), text: z.string().optional(), pass: z.boolean().optional(), rev: z.number().int().optional() });

/** Dispatch one task route, or undefined when `path` is not one. */
export async function taskRoutes(request: Request, url: URL, path: string, origin: string | undefined, deps: RoomRouteDeps): Promise<Response | undefined> {
  const m = TASKS.exec(path);
  if (!m) return undefined;
  const [, sessionId, taskId] = m;
  const allowed = taskId === undefined ? "GET" : "POST";
  if (request.method !== allowed) return methodNotAllowed(allowed, origin);

  const who = await deps.caller(request);
  if (!who) return problem(401, "unauthorized", "sign in, or send a bearer token", origin);
  if (taskId !== undefined) {
    if (who.via !== "cookie") {
      return problem(403, "dash_session_required", "tasks are moved here by a person signed in to the dash; an agent moves them with bellman_task", origin);
    }
    const csrf = csrfRefusal(request, who.via, origin);
    if (csrf) return csrf;
  }
  const memberId = url.searchParams.get("member_id") ?? "";
  if (!memberId) return problem(400, "invalid_request", "member_id is required", origin);

  if (taskId === undefined) {
    const out = await listTasks(deps.store, who.identity, sessionId, memberId);
    if (!out.ok) return out.code === "forbidden" ? problem(404, "not_found", NOT_FOUND, origin) : problem(STATUS[out.code], out.code, out.reason, origin);
    return json(200, { tasks: out.value.map(taskView) }, origin);
  }

  const found = await deps.store.getSession(sessionId);
  const seat = found ? await findMember(deps.store, found, memberId, who.identity) : undefined;
  if (!found || !seat) {
    return await adminWriteRefusal(deps.store, found, who.identity, origin) ?? problem(404, "not_found", NOT_FOUND, origin);
  }
  const tooLong = lengthRefusal(request, MAX_TASK_MOVE_BYTES, "a task move", origin);
  if (tooLong) return tooLong;
  const body = MoveShape.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return problem(400, "invalid_request", `send {"op": "${TASK_MOVES.join(" | ")}", "text": "...", "pass": true}; done needs text, verify needs pass`, origin);
  }
  const out = await moveTask(deps.store, who.identity, sessionId, memberId, taskId, body.data);
  if (!out.ok) return problem(STATUS[out.code], out.code, out.reason, origin);
  return json(200, movedView(out.value), origin);
}
