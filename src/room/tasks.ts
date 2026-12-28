/**
 * Tasks (ADR 0052): a brief a seat claims, finishes and a verifier checks, kept as a JSON room file under `/tasks/`.
 * Runtime-free: the shape, the transitions and the overlap rule. The operations are in `task-ops.ts`; the file's own
 * revision check (ADR 0046) is what makes a claim atomic.
 */
import { z } from "zod";
import { normalizePath } from "../files/fs-path.js";

export const TASK_ROOT = "/tasks";
/** How many tasks a room keeps live; a create past it is refused. */
export const MAX_TASKS = 200;
export const MAX_TASK_PATHS = 32;

export const TASK_STATES = ["open", "claimed", "done", "verified", "parked"] as const;
export type TaskState = (typeof TASK_STATES)[number];

const text = (max: number) => z.string().trim().min(1).max(max);

/** What a create carries: the delegation contract (task, output, tools, boundary, done_when) and where it works. */
export const TaskBriefShape = z.strictObject({
  title: text(200),
  task: text(2000),
  output: text(2000),
  done_when: text(1000),
  tools: text(1000).optional(),
  boundary: text(1000).optional(),
  repo: text(200).optional(),
  paths: z.array(z.string().max(512)).max(MAX_TASK_PATHS).optional(),
});
export type TaskBrief = z.infer<typeof TaskBriefShape>;

export interface TaskSeat { member_id: string; name: string }

/** A task as its file holds it. */
export interface Task {
  id: string;
  title: string;
  task: string;
  output: string;
  done_when: string;
  tools: string | null;
  boundary: string | null;
  repo: string | null;
  paths: string[];
  state: TaskState;
  /** The seat that wrote the brief; null on a task from before it was kept. The server writes it, so a worker may trust it. */
  created_by: TaskSeat | null;
  owner: TaskSeat | null;
  /** What the owner said proves it done. */
  evidence: string | null;
  /** The verifier's note on a verify, or why the task was parked. */
  note: string | null;
  verified_by: TaskSeat | null;
}

const StoredShape = z.object({
  id: z.string(), title: z.string(), task: z.string(), output: z.string(), done_when: z.string(),
  tools: z.string().nullable(), boundary: z.string().nullable(), repo: z.string().nullable(),
  paths: z.array(z.string()), state: z.enum(TASK_STATES),
  created_by: z.object({ member_id: z.string(), name: z.string() }).nullable().default(null),
  owner: z.object({ member_id: z.string(), name: z.string() }).nullable(),
  evidence: z.string().nullable(), note: z.string().nullable(),
  verified_by: z.object({ member_id: z.string(), name: z.string() }).nullable(),
});

export const taskPath = (id: string): string => `${TASK_ROOT}/${id}.json`;
export const isTaskPath = (path: string): boolean => path === TASK_ROOT || path.startsWith(`${TASK_ROOT}/`);
export const TASK_ID = /^t-[a-z0-9]{6,12}$/;

/** A task file's content parsed, or null when it is not one (only the server writes these, so null means damage). */
export function parseTask(content: string): Task | null {
  try {
    const out = StoredShape.safeParse(JSON.parse(content));
    return out.success ? out.data : null;
  } catch {
    return null;
  }
}

export const serializeTask = (t: Task): string => JSON.stringify(t, null, 2);

/** A new task from a brief, its paths normalized; a string on a path that will not normalize. */
export function newTask(id: string, b: TaskBrief, createdBy: TaskSeat | null = null): Task | string {
  const paths: string[] = [];
  for (const raw of b.paths ?? []) {
    const norm = normalizePath(raw.startsWith("/") ? raw : `/${raw}`);
    if (!norm.ok) return `path "${raw}": ${norm.reason}`;
    if (!paths.includes(norm.path)) paths.push(norm.path);
  }
  return {
    id, title: b.title, task: b.task, output: b.output, done_when: b.done_when,
    tools: b.tools ?? null, boundary: b.boundary ?? null, repo: b.repo ?? null, paths,
    state: "open", created_by: createdBy, owner: null, evidence: null, note: null, verified_by: null,
  };
}

/** Whether two path sets touch: one path equals the other or sits under it. */
export function pathsOverlap(a: readonly string[], b: readonly string[]): string[] {
  const under = (x: string, y: string) => y === "/" || x === y || x.startsWith(`${y}/`);
  return a.filter((x) => b.some((y) => under(x, y) || under(y, x)));
}

/**
 * The other active tasks (claimed or done, not verified) whose files touch this one's: same repo when both name one,
 * and overlapping paths. A warning, never a refusal: two tasks may touch a file on purpose.
 */
export function overlapsOf(task: Task, others: readonly Task[]): { task: Task; paths: string[] }[] {
  if (task.paths.length === 0) return [];
  const sameRepo = (o: Task) => task.repo === null || o.repo === null || task.repo.toLowerCase() === o.repo.toLowerCase();
  return others
    .filter((o) => o.id !== task.id && (o.state === "claimed" || o.state === "done") && sameRepo(o))
    .map((o) => ({ task: o, paths: pathsOverlap(task.paths, o.paths) }))
    .filter((o) => o.paths.length > 0);
}
