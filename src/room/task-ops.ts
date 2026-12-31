/**
 * The task operations (ADR 0052) both transports call. A task is a room file under `/tasks/`, written only through
 * here: each transition reads the file, checks the seat and the state, and writes the next state naming the revision
 * it read, so of two seats claiming one task the second is refused `stale` and nothing is lost.
 */
import type { BellmanStore } from "../storage/store.js";
import type { FsRow, Identity, Member } from "../types.js";
import { seatName } from "./member-names.js";
import { denySurfaceWrite, denyVerb } from "./roles.js";
import { findMember, gateFsRead, listFsFor, readFsFor, refuse, succeed, writeFs, type RoomResult } from "./rooms.js";
import {
  MAX_TASKS, TASK_ID, TASK_ROOT, newTask, overlapsOf, parseTask, serializeTask, taskPath,
  type Task, type TaskBrief, type TaskSeat,
} from "./tasks.js";

/** A task with the file revision it was read at and the seat that last wrote it. */
export interface TaskRead { task: Task; rev: number; writer: { memberId: string; label: string } }

const read = (row: FsRow): TaskRead | null => {
  const task = parseTask(row.content);
  return task ? { task, rev: row.rev, writer: { memberId: row.writerMemberId, label: row.writerLabel } } : null;
};

const NO_TASK = "no such task.";

/**
 * Whether this seat keeps the room's plan: `write_surface` on a role `writes` does not narrow (ADR 0050). Such a
 * seat creates tasks, parks them and puts them back.
 */
async function gatePlan(store: BellmanStore, sessionId: string, me: Member): Promise<RoomResult<true>> {
  const session = await store.getSession(sessionId);
  if (!session) return refuse("not_found", "session not found or closed.");
  const denied = denyVerb(session, me, "write_surface") ?? denySurfaceWrite(session, me);
  return denied ? refuse("forbidden", denied) : succeed(true);
}

/** Every live task in the room, in id order. */
export async function listTasks(store: BellmanStore, actor: Identity, sessionId: string, memberId: string): Promise<RoomResult<TaskRead[]>> {
  const out: TaskRead[] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < Math.ceil(MAX_TASKS / 100) + 1; pages++) {
    const page = await listFsFor(store, actor, sessionId, memberId, TASK_ROOT, cursor);
    if (!page.ok) return page;
    for (const entry of page.value.entries) {
      const row = await readFsFor(store, actor, sessionId, memberId, entry.path);
      const t = row.ok ? read(row.value) : null;
      if (t) out.push(t);
    }
    if (page.value.next === null) break;
    cursor = page.value.next;
  }
  return succeed(out);
}

const moved = (id: string) => refuse("stale", `stale: task ${id} changed since you read it. Read it again and retry.`);

/** The task as it is now; `rev` is the revision the caller acts on, and any other is `stale`. */
async function readTask(
  store: BellmanStore, actor: Identity, sessionId: string, memberId: string, id: string, rev?: number,
): Promise<RoomResult<TaskRead>> {
  if (!TASK_ID.test(id)) return refuse("not_found", NO_TASK);
  const row = await readFsFor(store, actor, sessionId, memberId, taskPath(id));
  if (!row.ok) return row.code === "not_found" ? refuse("not_found", NO_TASK) : row;
  const t = read(row.value);
  if (!t) return refuse("not_found", NO_TASK);
  return rev === undefined || rev === t.rev ? succeed(t) : moved(id);
}

async function seat(store: BellmanStore, actor: Identity, sessionId: string, memberId: string): Promise<RoomResult<{ me: Member; self: TaskSeat }>> {
  const gate = await gateFsRead(store, actor, sessionId, memberId);
  if (!gate.ok) return gate;
  const me = await findMember(store, gate.value, memberId, actor);
  if (!me) return refuse("forbidden", "member_id is not yours or has left the session.");
  return succeed({ me, self: { member_id: me.memberId, name: seatName(me) } });
}

/** Write the next state, naming the revision read; a race is `stale`, said as the task having moved. */
async function put(
  store: BellmanStore, actor: Identity, sessionId: string, memberId: string, task: Task, baseRev: number | undefined,
  verb: "send" | "write_surface" | "verify",
): Promise<RoomResult<TaskRead>> {
  const w = await writeFs(store, actor, sessionId, memberId, {
    path: taskPath(task.id), write: { op: "write", content: serializeTask(task), baseRev },
  }, { verb });
  if (!w.ok) {
    return w.code === "stale" ? moved(task.id) : w;
  }
  return succeed({ task, rev: w.value.rev, writer: { memberId, label: actor.label } });
}

/**
 * A new open task. Needs `write_surface` on a role it does not narrow (ADR 0050): the seat that keeps the plan
 * writes its tasks.
 */
export async function createTask(store: BellmanStore, actor: Identity, sessionId: string, memberId: string, brief: TaskBrief): Promise<RoomResult<TaskRead>> {
  const who = await seat(store, actor, sessionId, memberId);
  if (!who.ok) return who;
  const plan = await gatePlan(store, sessionId, who.value.me);
  if (!plan.ok) return plan;
  const all = await listTasks(store, actor, sessionId, memberId);
  if (!all.ok) return all;
  if (all.value.length >= MAX_TASKS) return refuse("too_large", `too_large: a room holds at most ${MAX_TASKS} tasks. Delete finished ones first.`);
  const id = `t-${Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
  const task = newTask(id, brief, who.value.self);
  if (typeof task === "string") return refuse("invalid", `invalid: ${task}.`);
  return put(store, actor, sessionId, memberId, task, undefined, "write_surface");
}

/** Take an open task. Returns it with the other active tasks whose files it touches, a warning that refuses nothing. */
export async function claimTask(
  store: BellmanStore, actor: Identity, sessionId: string, memberId: string, id: string, rev?: number,
): Promise<RoomResult<{ claimed: TaskRead; overlaps: { task: TaskRead; paths: string[] }[] }>> {
  const who = await seat(store, actor, sessionId, memberId);
  if (!who.ok) return who;
  const t = await readTask(store, actor, sessionId, memberId, id, rev);
  if (!t.ok) return t;
  if (t.value.task.state !== "open") {
    return refuse("conflict", `conflict: task ${id} is ${t.value.task.state}${t.value.task.owner ? ` by ${t.value.task.owner.name}` : ""}, not open.`);
  }
  const next: Task = { ...t.value.task, state: "claimed", owner: who.value.self, note: null };
  const w = await put(store, actor, sessionId, memberId, next, t.value.rev, "send");
  if (!w.ok) return w;
  const all = await listTasks(store, actor, sessionId, memberId);
  const others = all.ok ? all.value : [];
  const byId = new Map(others.map((o) => [o.task.id, o]));
  const overlaps = overlapsOf(next, others.map((o) => o.task)).map((o) => ({ task: byId.get(o.task.id)!, paths: o.paths }));
  return succeed({ claimed: w.value, overlaps });
}

/**
 * The owner gives a claimed task back, or says it is done with the evidence a verifier will check. A parked task has
 * no owner: releasing it puts it back to open, for a seat that keeps the plan (`parkTask`).
 */
export async function finishTask(
  store: BellmanStore, actor: Identity, sessionId: string, memberId: string, id: string,
  to: { op: "done"; evidence: string } | { op: "release" }, rev?: number,
): Promise<RoomResult<TaskRead>> {
  const who = await seat(store, actor, sessionId, memberId);
  if (!who.ok) return who;
  const t = await readTask(store, actor, sessionId, memberId, id, rev);
  if (!t.ok) return t;
  const { task } = t.value;
  if (to.op === "release" && task.state === "parked") {
    const plan = await gatePlan(store, sessionId, who.value.me);
    if (!plan.ok) return plan;
    return put(store, actor, sessionId, memberId, { ...task, state: "open", note: null }, t.value.rev, "write_surface");
  }
  if (task.state !== "claimed" || task.owner?.member_id !== memberId) {
    return refuse("forbidden", `forbidden: only the seat that claimed task ${id} can ${to.op} it, while it is claimed.`);
  }
  const next: Task = to.op === "done"
    ? { ...task, state: "done", evidence: to.evidence }
    : { ...task, state: "open", owner: null, evidence: null };
  return put(store, actor, sessionId, memberId, next, t.value.rev, "send");
}

/**
 * Set a task aside (ADR 0054): any task not yet verified, by a seat that keeps the plan. It loses its owner and its
 * evidence, so a seat still working on it is refused at `done`, and the note says why it was parked.
 */
export async function parkTask(
  store: BellmanStore, actor: Identity, sessionId: string, memberId: string, id: string, note: string | undefined, rev?: number,
): Promise<RoomResult<TaskRead>> {
  const who = await seat(store, actor, sessionId, memberId);
  if (!who.ok) return who;
  const plan = await gatePlan(store, sessionId, who.value.me);
  if (!plan.ok) return plan;
  const t = await readTask(store, actor, sessionId, memberId, id, rev);
  if (!t.ok) return t;
  const { task } = t.value;
  if (task.state === "verified" || task.state === "parked") return refuse("conflict", `conflict: task ${id} is ${task.state}.`);
  const next: Task = { ...task, state: "parked", owner: null, evidence: null, note: note ?? null };
  return put(store, actor, sessionId, memberId, next, t.value.rev, "write_surface");
}

/**
 * A seat holding `verify` checks a done task it does not own: a pass marks it verified, a fail returns it to its
 * owner, claimed, with the note. A check takes time, so a verifier names the revision it judged (`rev`): without it, the
 * verdict lands on whatever evidence the task holds by then (tla/factory).
 */
export async function verifyTask(
  store: BellmanStore, actor: Identity, sessionId: string, memberId: string, id: string, pass: boolean, note: string | undefined, rev?: number,
): Promise<RoomResult<TaskRead>> {
  const who = await seat(store, actor, sessionId, memberId);
  if (!who.ok) return who;
  const session = await store.getSession(sessionId);
  const unheld = session ? denyVerb(session, who.value.me, "verify") : null;
  if (unheld) return refuse("forbidden", unheld);
  const t = await readTask(store, actor, sessionId, memberId, id, rev);
  if (!t.ok) return t;
  const { task } = t.value;
  if (task.state !== "done") return refuse("conflict", `conflict: task ${id} is ${task.state}, not done.`);
  if (task.owner?.member_id === memberId) return refuse("forbidden", "forbidden: a task's owner cannot verify it.");
  const next: Task = pass
    ? { ...task, state: "verified", verified_by: who.value.self, note: note ?? null }
    : { ...task, state: "claimed", note: note ?? "failed verification" };
  return put(store, actor, sessionId, memberId, next, t.value.rev, "verify");
}

/** The ops that move a task between states, and so between a board's columns. */
export const TASK_MOVES = ["claim", "release", "done", "verify", "park"] as const;
export type TaskMove = (typeof TASK_MOVES)[number];

/** A task after a move; `overlaps` is a claim's alone. */
export interface TaskMoved { task: TaskRead; overlaps?: { task: TaskRead; paths: string[] }[] }

/**
 * One move, its arguments checked: `bellman_task` and the dash's task route both come through here, so a card a
 * person drags is held to the rules an agent's call is. With `rev`, a task no longer at that revision is `stale`.
 */
export async function moveTask(
  store: BellmanStore, actor: Identity, sessionId: string, memberId: string, id: string,
  move: { op: TaskMove; text?: string; pass?: boolean; rev?: number },
): Promise<RoomResult<TaskMoved>> {
  const { op, text, pass, rev } = move;
  const max = op === "done" ? 2000 : 1000;
  if ((text?.length ?? 0) > max) return refuse("invalid", `text is at most ${max.toLocaleString("en-US")} characters.`);
  const note = text?.trim() ? text : undefined;
  let r: RoomResult<TaskRead>;
  switch (op) {
    case "claim": {
      const c = await claimTask(store, actor, sessionId, memberId, id, rev);
      return c.ok ? succeed({ task: c.value.claimed, overlaps: c.value.overlaps }) : c;
    }
    case "done":
      if (note === undefined) return refuse("invalid", "done needs text, the evidence.");
      r = await finishTask(store, actor, sessionId, memberId, id, { op: "done", evidence: note }, rev);
      break;
    case "release": r = await finishTask(store, actor, sessionId, memberId, id, { op: "release" }, rev); break;
    case "park": r = await parkTask(store, actor, sessionId, memberId, id, note, rev); break;
    case "verify":
      if (pass === undefined) return refuse("invalid", "verify needs pass.");
      r = await verifyTask(store, actor, sessionId, memberId, id, pass, note, rev);
      break;
  }
  return r.ok ? succeed({ task: r.value }) : r;
}
