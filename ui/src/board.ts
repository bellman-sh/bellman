/**
 * The board (ADR 0054): the room's tasks in a column for each state. The tasks are the room's and not the board's, so
 * nothing here is a second copy to keep in step. Dragging a card, or choosing a column in its Move list, asks for one
 * bellman_task move as a seat of the reader's; the server decides, and a refusal is shown in its own words.
 */
import { el, text } from "./shared.js";
import type { Seat, TaskWire } from "./types.js";

export const COLUMNS = [
  ["open", "Open"], ["claimed", "Claimed"], ["done", "Done"], ["verified", "Verified"], ["parked", "Parked"],
] as const;
export type Column = (typeof COLUMNS)[number][0];

/** What a move to a column asks of bellman_task, and the text it takes with it. */
export interface Move {
  op: "claim" | "release" | "done" | "verify" | "park";
  pass?: boolean;
  ask?: { label: string; required: boolean };
}

/** The move that takes a card from one column to another, or null when no move does. */
export function moveFor(from: string, to: Column): Move | null {
  if (to === "parked") return from === "verified" || from === "parked" ? null : { op: "park", ask: { label: "Why park it (optional)", required: false } };
  switch (`${from}>${to}`) {
    case "open>claimed": return { op: "claim" };
    case "claimed>open":
    case "parked>open": return { op: "release" };
    case "claimed>done": return { op: "done", ask: { label: "What shows it is done", required: true } };
    case "done>verified": return { op: "verify", pass: true, ask: { label: "Note (optional)", required: false } };
    case "done>claimed": return { op: "verify", pass: false, ask: { label: "What failed", required: true } };
    default: return null;
  }
}

/**
 * The reader's seats that could make a move, by the verb each move needs and who owns the task. A courtesy, so the
 * card offers a seat that fits: the server checks the seat again and has the last word.
 */
export function seatsFor(move: Move, task: TaskWire, seats: readonly Seat[]): Seat[] {
  const owner = task.task.data.owner?.member_id;
  const parked = task.state === "parked";
  const holds = (verb: string) => seats.filter((s) => s.verbs.includes(verb));
  switch (move.op) {
    case "claim": return holds("send");
    case "done": return holds("send").filter((s) => s.member_id === owner);
    case "release": return parked ? holds("write_surface") : holds("send").filter((s) => s.member_id === owner);
    case "verify": return holds("verify").filter((s) => s.member_id !== owner);
    case "park": return holds("write_surface");
  }
}

/** Why no seat of the reader's can make a move, said where the card was dropped. */
const NO_SEAT: Record<Move["op"], string> = {
  claim: "You hold no seat here that can claim a task.",
  done: "Only the seat that claimed a task can say it is done.",
  release: "Only the seat that claimed a task can give it back, and only a seat that keeps the plan can bring back a parked one.",
  verify: "Verifying takes a seat that holds verify and does not own the task.",
  park: "Parking takes a seat that keeps the plan (write_surface).",
};

export interface BoardDeps {
  /** Ask for the move. Resolves to what to say on the board, or null when there is nothing to say. */
  move: (task: TaskWire, seat: Seat, move: Move, text: string) => Promise<string | null>;
}

export interface Board {
  root: HTMLElement;
  /** The room's tasks as last read, and the reader's seats. Held back while a move is being filled in or sent. */
  update(tasks: readonly TaskWire[], seats: readonly Seat[]): void;
  /** A failed read, said on the board; the cards stay as last read. */
  error(message: string): void;
}

export function createBoard(deps: BoardDeps): Board {
  let tasks: readonly TaskWire[] | null = null;
  let seats: readonly Seat[] = [];
  /** The move being filled in, and the ids it is for. */
  let filling: { id: string; to: Column; move: Move; seats: Seat[]; sending: boolean } | null = null;
  let dragged: string | null = null;
  /** Whether the line above the columns speaks of the last read, which the next one replaces, or of a move, which stays. */
  let ofRead = true;
  /** Tasks that arrived under a form or a drag, still to be drawn. */
  let behind = false;
  const says = el("p", { class: "muted", role: "status" }, "Reading the room's tasks…");
  const columns = el("div", { class: "columns" });
  const root = el("div", { class: "board" }, says, columns);

  const say = (message: string | null, read = false): void => { says.textContent = message ?? ""; ofRead = read; };

  async function send(task: TaskWire, seat: Seat, move: Move, words: string): Promise<void> {
    if (filling) filling.sending = true;
    say("Moving…");
    let said: string | null;
    try {
      said = await deps.move(task, seat, move, words);
    } catch (err) {
      said = `Move failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    filling = null;
    draw();
    say(said);
  }

  /** Start a move: sent at once when it needs no words and one seat fits, else asked for on the card. */
  function start(id: string, to: Column): void {
    const task = tasks?.find((t) => t.id === id);
    if (!task || task.state === to || filling?.sending) return;
    const move = moveFor(task.state, to);
    if (!move) {
      say(`This task is ${task.state}; it does not move straight to ${to}.`);
      draw();
      return;
    }
    const fit = seatsFor(move, task, seats);
    if (fit.length === 0) {
      say(NO_SEAT[move.op]);
      draw();
      return;
    }
    filling = { id, to, move, seats: fit, sending: false };
    if (!move.ask && fit.length === 1) {
      void send(task, fit[0], move, "");
      return;
    }
    say(null);
    draw();
    root.querySelector<HTMLElement>("form textarea, form select")?.focus();
  }

  function form(task: TaskWire, f: NonNullable<typeof filling>): HTMLFormElement {
    const as = el("select", { "aria-label": "Move as" }, ...f.seats.map((s) => {
      const option = el("option", {}, `${s.role} (${s.member_id})`);
      option.value = s.member_id;
      return option;
    }));
    const words = el("textarea", { rows: "3", maxlength: f.move.op === "done" ? "2000" : "1000" });
    const ask = f.move.ask;
    if (ask) {
      words.setAttribute("aria-label", ask.label);
      words.placeholder = ask.label;
      words.required = ask.required;
    }
    const cancel = el("button", { type: "button" }, "Cancel");
    cancel.addEventListener("click", () => { filling = null; draw(); });
    const go = el("button", { type: "submit", class: "primary" }, `Move to ${f.to}`);
    const node = el("form", {},
      f.seats.length > 1 && el("label", { class: "muted" }, "As ", as),
      ask && words,
      el("div", { class: "actions" }, go, cancel));
    node.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (f.sending) return;
      if (ask?.required && !words.value.trim()) { say(`${ask.label}?`); return; }
      go.disabled = true;
      void send(task, f.seats.find((s) => s.member_id === as.value) ?? f.seats[0], f.move, words.value.trim());
    });
    return node;
  }

  function card(t: TaskWire): HTMLElement {
    const d = t.task.data;
    const node = el("article", { class: "task", draggable: "true" },
      el("strong", {}, text(d.title)),
      d.owner && el("p", { class: "muted" }, text(d.owner.name)),
      d.evidence && el("p", { class: "words" }, `Evidence: ${text(d.evidence)}`),
      d.note && el("p", { class: "words" }, `Note: ${text(d.note)}`),
      el("details", {}, el("summary", { class: "muted" }, t.id),
        el("p", { class: "words" }, text(d.task)),
        el("p", { class: "words" }, `Output: ${text(d.output)}`),
        el("p", { class: "words" }, `Done when: ${text(d.done_when)}`)));
    node.addEventListener("dragstart", (ev) => {
      dragged = t.id;
      // Firefox starts no drag without data; the id is the server's, and `dragged` is what a drop reads.
      ev.dataTransfer?.setData("text/plain", t.id);
    });
    node.addEventListener("dragend", () => {
      dragged = null;
      if (behind && filling === null) draw();
    });
    if (filling?.id === t.id) {
      // Not draggable under its form, or selecting text in it would drag the card.
      node.setAttribute("draggable", "false");
      node.append(form(t, filling));
      return node;
    }
    // The same moves without a drag: for a keyboard, and for touch, where a browser starts no drag.
    const to = COLUMNS.filter(([state]) => {
      const move = moveFor(t.state, state);
      return move !== null && seatsFor(move, t, seats).length > 0;
    });
    if (to.length > 0) {
      const pick = el("select", { "aria-label": "Move" }, el("option", { value: "" }, "Move to…"),
        ...to.map(([state, name]) => el("option", { value: state }, name)));
      pick.addEventListener("change", () => start(t.id, pick.value as Column));
      node.append(pick);
    }
    return node;
  }

  function draw(): void {
    behind = false;
    const all = tasks ?? [];
    columns.replaceChildren(...COLUMNS.map(([state, name]) => {
      const mine = all.filter((t) => t.state === state);
      const column = el("section", { class: "column", "data-state": state, "aria-label": name },
        el("h4", {}, name, el("span", { class: "muted" }, ` ${mine.length}`)), ...mine.map(card));
      column.addEventListener("dragover", (ev) => {
        if (dragged === null) return;
        ev.preventDefault();
        column.classList.add("over");
      });
      column.addEventListener("dragleave", () => column.classList.remove("over"));
      column.addEventListener("drop", (ev) => {
        ev.preventDefault();
        column.classList.remove("over");
        const id = dragged;
        dragged = null;
        if (id !== null) start(id, state);
      });
      return column;
    }));
  }

  return {
    root,
    update(next, mine) {
      const same = tasks !== null && !behind && JSON.stringify([tasks, seats]) === JSON.stringify([next, mine]);
      tasks = next;
      seats = mine;
      if (ofRead) say(next.length === 0 ? "No tasks yet. A seat that keeps the plan adds them with bellman_task." : null, true);
      // A redraw under a form or a drag would take it away, and one that changes nothing would close an open brief.
      if (same) return;
      if (filling === null && dragged === null) draw();
      else behind = true;
    },
    error: (message) => say(message, true),
  };
}
