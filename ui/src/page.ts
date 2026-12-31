/**
 * The page's screens and reads, with the host's calls handed in (canvas spec
 * D6, D7). main.ts gives it the ext-apps App; the tests give it fakes. The
 * first cut kept this inside main.ts, where nothing could test it, and the
 * review found four wiring bugs there: this module is their fix and their test.
 *
 * Reads: the monitor's is only ever bellman_rooms (spec D3): through the
 * bridge, a bellman_sync from here would count as the agent having seen the
 * events it returned, and they would never reach it. The canvas's is only ever
 * bellman_surface (canvas spec D1), and bellman_task's list beside it when the
 * surface holds a board (ADR 0054). The one write is a card moved on a board,
 * a bellman_task call a person made by hand. One read per key is in flight at a time, so
 * the timer and a button cannot start a second while one is running.
 *
 * Navigation: every result the host delivers, and every read a person starts
 * (Rooms, Surface, Refresh), bumps `generation`; a read that was in flight
 * before the bump drops its answer, so a late poll cannot put back a screen the
 * person just left.
 */
import { createCanvas, type Canvas } from "./canvas.js";
import { renderCard } from "./card.js";
import { renderJoin, verdictMessage, type Delivery } from "./join.js";
import { renderMonitor } from "./monitor.js";
import { firstText, pickScreen, type ToolOutcome } from "./screen.js";
import { el, text } from "./shared.js";
import type { Seat, SurfaceResult, TaskWire } from "./types.js";

/** How often the monitor re-reads bellman_rooms, and the canvas bellman_surface, while the page is visible. */
export const POLL_MS = 15_000;

export interface PageDeps {
  root: HTMLElement;
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolOutcome>;
  /** The human's verdict from the join screen, as one user message (spec D5, D6). */
  sendMessage: (text: string) => Delivery | Promise<Delivery>;
  openLink: (url: string) => void;
  /** The probe's promise (artifact.ts): the first canvas draw waits for it (canvas spec D9). */
  nestedFrames: Promise<boolean>;
  visible?: () => boolean;
  pollMs?: number;
}

export interface Page {
  /** A result the host delivered: a navigation. */
  render(result: ToolOutcome): void;
  /** The monitor, read again. `user` marks a person's click, which outranks a read in flight. */
  rooms(opts?: { user?: boolean }): Promise<void>;
  /** One room's surface, read again. */
  surface(sessionId: string, opts?: { user?: boolean }): Promise<void>;
  stop(): void;
}

type Current = { kind: "monitor" } | { kind: "canvas"; sessionId: string; canvas: Canvas } | null;

export function createPage(deps: PageDeps): Page {
  const { root } = deps;
  /** session_id to the first last_event cursor this view saw (spec D4). */
  const seen = new Map<string, number>();
  const pollMs = deps.pollMs ?? POLL_MS;
  const visible = deps.visible ?? (() => document.visibilityState === "visible");
  let current: Current = null;
  /** The reader's seats in the room on the canvas, as its last read named them. */
  let seats: readonly Seat[] = [];
  let timer: number | undefined;
  let generation = 0;
  const inFlight = new Map<string, Promise<void>>();
  /** Bumped by every read of the tasks and every move, so an answer from before either is dropped. */
  let taskReads = 0;

  const show = (node: HTMLElement): void => root.replaceChildren(node);

  /** A failed read keeps the screen: the canvas says so on its status line; the monitor shows the error until its next poll re-renders it. */
  function failed(err: unknown): void {
    const message = `Refresh failed: ${err instanceof Error ? err.message : String(err)}`;
    if (current?.kind === "canvas") current.canvas.error(message);
    else show(el("p", { class: "error" }, message));
  }

  function stopPolling(): void {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  }

  function startPolling(): void {
    stopPolling();
    timer = window.setInterval(() => {
      if (!visible()) return;
      if (current?.kind === "canvas") void surface(current.sessionId);
      else if (current?.kind === "monitor") void rooms();
    }, pollMs);
  }

  function read(key: string, name: string, args: Record<string, unknown>, user: boolean): Promise<void> {
    if (user) generation++;
    const mine = generation;
    const pending = inFlight.get(key);
    if (pending && !user) return pending;
    // `let` with a definite assignment: the body refers to `run` after its first await, which TypeScript cannot see.
    let run!: Promise<void>;
    run = (async () => {
      try {
        const result = await deps.callTool(name, args);
        if (mine === generation) render(result, false);
      } catch (err) {
        if (mine === generation) failed(err);
      } finally {
        if (inFlight.get(key) === run) inFlight.delete(key);
      }
    })();
    inFlight.set(key, run);
    return run;
  }

  const rooms = (opts: { user?: boolean } = {}): Promise<void> => read("rooms", "bellman_rooms", {}, opts.user ?? false);
  const surface = (sessionId: string, opts: { user?: boolean } = {}): Promise<void> =>
    read(sessionId, "bellman_surface", { session_id: sessionId }, opts.user ?? false);

  /** The tasks a canvas's boards show, read as any one of the reader's seats: every seat reads the same list. */
  async function readTasks(sessionId: string, canvas: Canvas, seats: readonly Seat[]): Promise<void> {
    const mine = ++taskReads;
    const fresh = () => mine === taskReads && current?.kind === "canvas" && current.canvas === canvas;
    try {
      const r = await deps.callTool("bellman_task", { session_id: sessionId, member_id: seats[0].member_id, op: "list" });
      if (!fresh()) return;
      const tasks = (r.structuredContent as { tasks?: TaskWire[] } | undefined)?.tasks;
      if (r.isError || !Array.isArray(tasks)) canvas.tasksError(`Tasks not read: ${firstText(r) ?? "the call failed."}`);
      else canvas.tasks(tasks, seats);
    } catch (err) {
      if (fresh()) canvas.tasksError(`Tasks not read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** After a surface is drawn: its boards' tasks, when it has a board and the reader a seat to read them as. */
  function tasksFor(data: SurfaceResult, canvas: Canvas): void {
    if (!canvas.hasBoard()) return;
    // bellman_confirm's result names no seats, so the surface is read once more for them.
    if (data.your_seats === undefined) void surface(data.session_id);
    else if (data.your_seats.length === 0) canvas.tasksError("Only a member still in the room reads its tasks.");
    else void readTasks(data.session_id, canvas, data.your_seats);
  }

  async function showCanvas(data: SurfaceResult, mine: number): Promise<void> {
    const nested = await deps.nestedFrames;
    if (mine !== generation) return;
    if (current?.kind === "canvas" && current.sessionId === data.session_id) {
      current.canvas.update(data);
      if (!current.canvas.root.isConnected) show(current.canvas.root);
      seats = data.your_seats ?? seats;
      tasksFor(data, current.canvas);
      return;
    }
    seats = data.your_seats ?? [];
    const canvas: Canvas = createCanvas(data, {
      nested,
      onRefresh: () => void surface(data.session_id, { user: true }),
      onRooms: () => void rooms({ user: true }),
      openLink: deps.openLink,
      moveTask: async (task, seat, move, words) => {
        taskReads++;
        const r = await deps.callTool("bellman_task", {
          session_id: data.session_id, member_id: seat.member_id, op: move.op, id: task.id, rev: task.rev,
          ...(words ? { text: words } : {}), ...(move.pass === undefined ? {} : { pass: move.pass }),
        });
        // Read again either way: a refusal is often a card someone else has moved.
        await readTasks(data.session_id, canvas, seats);
        if (r.isError) return firstText(r) ?? "The move was refused.";
        const overlaps = (r.structuredContent as { overlaps?: TaskWire[] } | undefined)?.overlaps ?? [];
        return overlaps.length === 0 ? null : `Also working in those files: ${overlaps.map((o) => text(o.task.data.title)).join(", ")}.`;
      },
    });
    current = { kind: "canvas", sessionId: data.session_id, canvas };
    show(canvas.root);
    // The first draw fits (canvas spec D6): the viewport has a size only now that it is in the document.
    canvas.fit();
    startPolling();
    tasksFor(data, canvas);
  }

  function render(result: ToolOutcome, navigation: boolean): void {
    if (navigation) generation++;
    const mine = generation;
    const screen = pickScreen(result);
    switch (screen.kind) {
      case "join":
        current = null;
        stopPolling();
        // The human's decision, handed to the agent as one user message of
        // identifiers (spec D5, D6). The agent calls bellman_confirm itself.
        // The screen reports "sent" only once the host has accepted it.
        show(renderJoin(screen.data, (verdict) => deps.sendMessage(verdictMessage(verdict))));
        return;
      case "card":
        current = null;
        stopPolling();
        show(renderCard(screen.data, deps.openLink, Date.now()));
        return;
      case "monitor":
        current = { kind: "monitor" };
        show(renderMonitor(screen.data, seen, () => void rooms({ user: true }), Date.now(), (id) => void surface(id, { user: true })));
        startPolling();
        return;
      case "canvas":
        void showCanvas(screen.data, mine);
        return;
      case "error":
        current = null;
        stopPolling();
        show(el("p", { class: "error" }, screen.text));
        return;
      case "none":
        current = null;
        stopPolling();
        show(el("p", { class: "muted" }, screen.text));
        return;
    }
  }

  return { render: (result) => render(result, true), rooms, surface, stop: stopPolling };
}
