/**
 * A factory line a test can stop at every point that matters: a lead, a builder and two verifiers as `bellman work`
 * runs them, on one task in a real store. A worker stops at a gate before each headless run and before each move, and
 * the test says what happens there: the run passes or fails, the move arrives, or the connection drops before or after
 * it lands. A worker can also be killed at a gate and started again. git is a stand-in that knows commits by number.
 */
import { work, type RunResult, type WorkDeps, type WorkRole } from "../../src/client/work.js";
import { taskView, movedView } from "../../src/projections.js";
import { createTask, listTasks, moveTask, type TaskMove } from "../../src/room/task-ops.js";
import type { Task } from "../../src/room/tasks.js";
import { resolveManifest } from "../../src/room/manifest.js";
import { MemoryStore } from "../../src/storage/memory-store.js";
import type { Identity } from "../../src/types.js";
import { manifestFixture, member, session } from "./fixtures.js";

const ROOM = "qs_test";
const me: Identity = { userId: "u_jesse", orgId: "org_codenerd", plan: "team", role: "admin", label: "jesse@codenerd" };
const LEAD = "m_lead";
export type WorkerName = "builder" | "v1" | "v2";
export const WORKERS: readonly WorkerName[] = ["builder", "v1", "v2"];

/** A commit is its number, forty digits wide. 0 is the base. */
const sha = (n: number) => String(n).padStart(40, "0");
export const versionIn = (text: string | null) => Number(/^commit 0*(\d+)$/m.exec(text ?? "")?.[1] ?? 0);

export type RunOutcome = "pass" | "fail";
export type MoveOutcome = "arrives" | "lost before" | "lost after";
export type Gate =
  | { at: "run"; go(outcome: RunOutcome): Promise<void> }
  | { at: "move"; op: string; go(outcome: MoveOutcome): Promise<void> };

const ok = (stdout = ""): RunResult => ({ status: 0, stdout, stderr: "", timedOut: false });
const no = (status = 1): RunResult => ({ status, stdout: "", stderr: "no", timedOut: false });
const tick = () => new Promise<void>((r) => setImmediate(r));

class Station {
  gate: Gate | null = null;
  running = false;
  /** Counts starts, so that what a killed process still does is ignored. */
  life = 0;
  files = new Map<string, string>();
  constructor(readonly name: WorkerName, readonly role: WorkRole, readonly memberId: string) {
    this.files.set(this.state, JSON.stringify({ session_id: ROOM, member_id: memberId, runs: {} }));
  }
  get state() { return `/app/.git/bellman/work-${this.role}.json`; }
  get saved() { return JSON.parse(this.files.get(this.state)!) as { runs: Record<string, number>; owed?: { move: { op: string } } | null }; }
}

export class FactoryLine {
  readonly store = new MemoryStore();
  readonly stations: Record<WorkerName, Station> = {
    builder: new Station("builder", "builder", "m_builder"),
    v1: new Station("v1", "verifier", "m_v1"),
    v2: new Station("v2", "verifier", "m_v2"),
  };
  /** What the workers told the room, and what they printed. */
  readonly said: string[] = [];
  readonly log: string[] = [];
  /** Commits made so far, and the builder's checkout: its head, and whether the check passes there. */
  made = 0;
  private head = 0;
  private passes = false;
  private dirty = false;
  private made_worktree = false;
  id = "";

  constructor(readonly attempts = 2) {}

  async open(): Promise<this> {
    const seat = (memberId: string, roomRole: string) => member({ memberId, roomRole });
    await this.store.createSession(session({
      manifest: resolveManifest(manifestFixture({ preset: "team" })),
      members: [seat(LEAD, "lead"), seat("m_builder", "builder"), seat("m_v1", "verifier"), seat("m_v2", "verifier")],
    }));
    const r = await createTask(this.store, me, ROOM, LEAD, { title: "T", task: "t", output: "o", done_when: "d" });
    if (!r.ok) throw new Error(r.reason);
    this.id = r.value.task.id;
    return this;
  }

  async task(): Promise<Task & { rev: number }> {
    const r = await listTasks(this.store, me, ROOM, LEAD);
    if (!r.ok) throw new Error(r.reason);
    return { ...r.value[0].task, rev: r.value[0].rev };
  }

  async lead(op: "park" | "release"): Promise<void> {
    const r = await moveTask(this.store, me, ROOM, LEAD, this.id, { op });
    if (!r.ok) throw new Error(r.reason);
  }

  /** Starts a worker, and waits until it is at a gate or has stopped because nothing is ready. */
  async start(name: WorkerName): Promise<void> {
    const s = this.stations[name];
    const life = ++s.life;
    s.running = true;
    s.gate = null;
    void work([s.role, "--check", "check", "--attempts", String(this.attempts), "--once"], this.deps(s, life))
      .then(() => { if (s.life === life) { s.running = false; s.gate = null; } });
    await this.rest(s);
  }

  /** The power goes: what the worker saved stays, and nothing else. */
  kill(name: WorkerName): void {
    const s = this.stations[name];
    s.life++;
    s.running = false;
    s.gate = null;
  }

  private async rest(s: Station): Promise<void> {
    for (let i = 0; s.running && s.gate === null; i++) {
      if (i > 5000) throw new Error(`${s.name} neither stopped nor reached a gate`);
      await tick();
    }
  }

  private stop<T>(s: Station, life: number, gate: (settle: (value: () => Promise<T>) => Promise<void>) => Gate): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (s.life !== life) return; // Killed: it waits for ever.
      s.gate = gate(async (value) => {
        s.gate = null;
        await value().then(resolve, reject);
        await this.rest(s);
      });
    });
  }

  private deps(s: Station, life: number): WorkDeps {
    return {
      connect: async () => ({ callTool: (p: { name: string; arguments?: Record<string, unknown> }) => this.call(s, life, p.name, p.arguments ?? {}), close: async () => undefined }) as never,
      run: async (command, args, options) => {
        if (command === "sh") return s.role === "verifier" || this.passes ? ok() : no();
        if (command === "git") return this.git(s, options.cwd, args[1] === "core.hooksPath=/dev/null" ? args.slice(2) : args);
        return this.stop<RunResult>(s, life, (settle) => ({
          at: "run",
          go: (outcome) => settle(async () => {
            if (s.role === "builder") [this.dirty, this.passes] = [true, outcome === "pass"];
            const answer = s.role === "builder" ? {} : { structured_output: { pass: outcome === "pass", findings: outcome } };
            return ok(JSON.stringify({ is_error: false, subtype: "success", result: "ok", total_cost_usd: 0.5, ...answer }));
          }),
        }));
      },
      readText: (path) => s.files.get(path) ?? null,
      writeText: (path, text) => { if (s.life === life) s.files.set(path, text); },
      joinCode: undefined, cwd: "/app", sleep: async () => undefined, every: () => () => undefined,
      out: (l) => this.log.push(`${s.name}: ${l}`), err: (l) => this.log.push(`${s.name}: ERR ${l}`),
    };
  }

  private git(s: Station, cwd: string, args: string[]): RunResult {
    const inWork = cwd !== "/app";
    switch (args[0]) {
      case "rev-parse":
        if (args.includes("--git-common-dir")) return ok("/app\n/app/.git\n");
        if (args.includes("--show-toplevel")) return this.made_worktree ? ok(cwd) : no();
        if (args.includes("HEAD") && inWork) return ok(sha(this.head));
        return args.includes("--quiet") ? no() : ok(sha(0));
      case "worktree": if (args[1] === "add" && s.role === "builder") this.made_worktree = true; return ok();
      case "merge-base": return ok(sha(0));
      case "add": return ok();
      case "diff": return args.includes("--name-only") ? ok("a.txt\n") : this.dirty ? no() : ok();
      case "-c": this.head = ++this.made; this.dirty = false; return ok();
      default: return ok();
    }
  }

  private async call(s: Station, life: number, name: string, args: Record<string, unknown>) {
    const data = (structuredContent: unknown) => ({ content: [], structuredContent });
    const refused = (text: string) => ({ content: [{ type: "text", text }], isError: true });
    if (name === "bellman_rooms") return data({ rooms: [{ session_id: ROOM, your_seats: [LEAD, "m_builder", "m_v1", "m_v2"].map((member_id) => ({ member_id })) }] });
    if (name === "bellman_send") { this.said.push((args.payload as { text: string }).text); return data({}); }
    if (name !== "bellman_task") return data({ cursor: 0, events: [] });
    if (args.op === "list") {
      const r = await listTasks(this.store, me, ROOM, s.memberId);
      return r.ok ? data({ tasks: r.value.map(taskView) }) : refused(r.reason);
    }
    return this.stop(s, life, (settle) => ({
      at: "move", op: String(args.op),
      go: (outcome) => settle(async () => {
        if (outcome === "lost before") throw new Error("connection lost");
        const { op, text, pass, rev } = args as { op: TaskMove; text?: string; pass?: boolean; rev?: number };
        const r = await moveTask(this.store, me, ROOM, s.memberId, String(args.id), { op, text, pass, rev } as never);
        if (outcome === "lost after") throw new Error("connection lost");
        return r.ok ? data(movedView(r.value)) : refused(r.reason);
      }),
    }));
  }
}

/** Numbers from 0 to n - 1, the same for the same seed. */
export function dice(seed: number): (n: number) => number {
  let a = seed;
  return (n) => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % n;
  };
}
