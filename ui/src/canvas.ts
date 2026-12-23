/**
 * The canvas screen (canvas spec D5 to D8): the surface as cards on a
 * transformed layer, lines between them, and the controls. The surface is
 * read-only here: a button reads again, opens a link through the host, or moves
 * the view. A board's cards are the room's tasks, and those move (board.ts).
 */
import { artifactFrame } from "./artifact.js";
import { createBoard, type Board, type BoardDeps } from "./board.js";
import { borderPoint, centerOf, fit, layout, zoomAbout, type Box, type Line, type Transform } from "./canvas-layout.js";
import { el, relative, seatsLine, text } from "./shared.js";
import type { Seat, SurfaceItemWire, SurfaceResult, TaskWire, Untrusted } from "./types.js";

export const DASH_ORIGIN = "https://dash.bellman.sh";
/** The room's canvas page in the panel (`roomRoute` in dash's src/router.tsx). */
export const dashRoomUrl = (sessionId: string): string => `${DASH_ORIGIN}/rooms/${encodeURIComponent(sessionId)}`;

export interface CanvasDeps {
  /** The probe's verdict (artifact.ts): whether an html body renders here or opens in dash. */
  nested: boolean;
  onRefresh: () => void;
  onRooms: () => void;
  openLink: (url: string) => void;
  /** A card moved on a board (ADR 0054). */
  moveTask: BoardDeps["move"];
}

export interface Canvas {
  root: HTMLElement;
  /** A new result: the status line always; the cards only when the cursor moved (spec D7). */
  update(r: SurfaceResult, now?: number): void;
  /** Fit every card in the viewport. The page calls it once the root is in the document, where the viewport first has a size (spec D6). */
  fit(): void;
  /** A failed read, said on the status line; the next answer overwrites it. The screen stays. */
  error(message: string): void;
  /** Whether a board is on the canvas, and so whether the room's tasks are worth reading. */
  hasBoard(): boolean;
  /** The room's tasks as just read, for every board here. */
  tasks(tasks: readonly TaskWire[], seats: readonly Seat[]): void;
  /** A failed read of the tasks, said on the boards. */
  tasksError(message: string): void;
  transform(): Transform;
}

const ZOOM_STEP = 1.25;
const PAN_STEP = 40;
const SVG = "http://www.w3.org/2000/svg";

/** The body as an http(s) URL, or null: a peer's body is not trusted to be one. */
export function httpUrl(body: string | null): string | null {
  try {
    const url = new URL(body ?? "");
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

const size = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

const blobLine = (blob: NonNullable<SurfaceItemWire["blob"]>): HTMLElement =>
  el("p", { class: "muted" }, `${blob.name} · ${size(blob.bytes)} · ${blob.type}`);

function openInDash(sessionId: string, deps: CanvasDeps): HTMLButtonElement {
  const button = el("button", {}, "Open in dash");
  button.addEventListener("click", () => deps.openLink(dashRoomUrl(sessionId)));
  return button;
}

/** A class name from the kind, for a kind the server validated; anything else is "other". No peer text in an attribute. */
const kindClass = (kind: string): string => (/^[a-z]{1,16}$/.test(kind) ? kind : "other");

/** One card. The header is the envelope's, never the body's (spec, Trust). */
function renderCard(e: Untrusted<SurfaceItemWire>, box: Box, sessionId: string, deps: CanvasDeps, now: number, signal: AbortSignal, board: (key: string) => Board): HTMLElement {
  const item = e.data;
  const card = el("article", { class: `item kind-${kindClass(item.kind)}` });
  card.style.left = `${box.x}px`;
  card.style.top = `${box.y}px`;
  card.style.width = `${box.w}px`;
  card.style.minHeight = `${box.h}px`;
  card.append(el("header", { class: "muted" }, el("span", { class: "by" }, text(e.origin.label)), " · ", el("span", { title: item.at }, relative(item.at, now))));
  if (item.title) card.append(el("h3", {}, text(item.title)));
  switch (item.kind) {
    case "text":
      card.append(el("p", { class: "body" }, text(item.body)));
      break;
    case "link": {
      const url = httpUrl(item.body);
      const open = el("button", {}, "Open");
      open.disabled = url === null;
      if (url) open.addEventListener("click", () => deps.openLink(url));
      card.append(el("p", { class: "muted" }, url ? new URL(url).host : "not a web address"), open);
      break;
    }
    case "file":
    case "image":
      if (item.blob) card.append(blobLine(item.blob));
      card.append(openInDash(sessionId, deps));
      break;
    case "diagram":
      card.append(el("pre", {}, text(item.body)), openInDash(sessionId, deps));
      break;
    case "html":
      if (item.body !== null && deps.nested) {
        card.append(artifactFrame(item.body, signal));
      } else {
        if (item.blob) card.append(blobLine(item.blob));
        card.append(
          el("p", { class: "muted" }, item.body !== null ? "This host does not render artifacts here." : "Stored as a file; the page cannot read it here."),
          openInDash(sessionId, deps),
        );
      }
      break;
    case "widget": {
      // A widget runs in the client that owns it, never here: the card names it, and its body (config) is never drawn.
      const w = item.widget;
      if (!w) break;
      const owner = w.owner === e.origin.memberId ? `on ${e.origin.label}'s machine` : `owner ${w.owner}`;
      card.append(el("p", { class: "muted" }, `${text(w.plugin)} · ${text(owner)}`), openInDash(sessionId, deps));
      break;
    }
    case "board":
      // Its own height and not a least one: the columns scroll inside it.
      card.style.height = `${box.h}px`;
      card.append(board(item.key).root);
      break;
    default:
      card.append(el("p", { class: "muted" }, `${text(item.kind)} item`));
  }
  return card;
}

function renderLines(lines: readonly Line[]): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", "lines");
  svg.setAttribute("overflow", "visible");
  // One arrowhead, drawn at each line's end: a connector reads from its `from` to its `to`.
  const defs = document.createElementNS(SVG, "defs");
  const marker = document.createElementNS(SVG, "marker");
  for (const [name, value] of [["id", "bellman-arrow"], ["viewBox", "0 0 10 10"], ["refX", "10"], ["refY", "5"], ["markerWidth", "8"], ["markerHeight", "8"], ["orient", "auto-start-reverse"]]) {
    marker.setAttribute(name, value);
  }
  const head = document.createElementNS(SVG, "path");
  head.setAttribute("d", "M0,0 L10,5 L0,10 z");
  marker.append(head);
  defs.append(marker);
  svg.append(defs);
  for (const l of lines) {
    // The line runs border to border, so its arrowhead and its label sit in the gap: cards are drawn over the lines.
    const a = borderPoint(l.from, centerOf(l.to));
    const b = borderPoint(l.to, centerOf(l.from));
    const line = document.createElementNS(SVG, "line");
    line.setAttribute("marker-end", "url(#bellman-arrow)");
    line.setAttribute("x1", String(a.x));
    line.setAttribute("y1", String(a.y));
    line.setAttribute("x2", String(b.x));
    line.setAttribute("y2", String(b.y));
    svg.append(line);
    if (l.label) {
      const label = document.createElementNS(SVG, "text");
      label.setAttribute("x", String((a.x + b.x) / 2));
      label.setAttribute("y", String((a.y + b.y) / 2 - 6));
      label.textContent = l.label;
      svg.append(label);
    }
  }
  return svg;
}

export function createCanvas(first: SurfaceResult, deps: CanvasDeps, now = Date.now()): Canvas {
  let t: Transform = { tx: 0, ty: 0, k: 1 };
  let drawn: number | null = null;
  let boxes: Box[] = [];
  /** The listeners of the frames on screen; aborted on every redraw, so none outlives its frame. */
  let frames = new AbortController();
  /** One board per key, kept across redraws so a move half filled in outlives a change elsewhere on the surface. */
  let boards = new Map<string, Board>();
  let read: { tasks: readonly TaskWire[]; seats: readonly Seat[] } | null = null;
  const boardAt = (key: string): Board => {
    let b = boards.get(key);
    if (!b) {
      b = createBoard({ move: deps.moveTask });
      if (read) b.update(read.tasks, read.seats);
      boards.set(key, b);
    }
    return b;
  };
  const layer = el("div", { class: "layer" });
  const viewport = el("div", { class: "viewport", tabindex: "0", "aria-label": "Surface canvas" }, layer);
  const status = el("p", { class: "muted", role: "status" });
  const title = el("h1", {});

  const dims = () => ({ w: viewport.clientWidth, h: viewport.clientHeight });
  const setT = (next: Transform) => {
    t = next;
    layer.style.transform = `translate(${t.tx}px, ${t.ty}px) scale(${t.k})`;
  };
  const centre = () => ({ x: dims().w / 2, y: dims().h / 2 });

  const rooms = el("button", {}, "Rooms");
  rooms.addEventListener("click", () => deps.onRooms());
  const refresh = el("button", {}, "Refresh");
  refresh.addEventListener("click", () => deps.onRefresh());
  const fitButton = el("button", {}, "Fit");
  fitButton.addEventListener("click", () => setT(fit(boxes, dims())));
  const zoomIn = el("button", { "aria-label": "Zoom in" }, "+");
  zoomIn.addEventListener("click", () => setT(zoomAbout(t, t.k * ZOOM_STEP, centre())));
  const zoomOut = el("button", { "aria-label": "Zoom out" }, "−");
  zoomOut.addEventListener("click", () => setT(zoomAbout(t, t.k / ZOOM_STEP, centre())));

  viewport.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const r = viewport.getBoundingClientRect();
    setT(zoomAbout(t, t.k * Math.exp(-ev.deltaY * 0.001), { x: ev.clientX - r.left, y: ev.clientY - r.top }));
  }, { passive: false });

  // A drag that starts on the background pans; one that starts on a card is the card's (text selection, a button).
  let drag: { x: number; y: number } | null = null;
  viewport.addEventListener("pointerdown", (ev) => {
    if ((ev.target as Element).closest(".item")) return;
    drag = { x: ev.clientX, y: ev.clientY };
    viewport.setPointerCapture?.(ev.pointerId);
  });
  viewport.addEventListener("pointermove", (ev) => {
    if (!drag) return;
    setT({ ...t, tx: t.tx + ev.clientX - drag.x, ty: t.ty + ev.clientY - drag.y });
    drag = { x: ev.clientX, y: ev.clientY };
  });
  const endDrag = () => { drag = null; };
  viewport.addEventListener("pointerup", endDrag);
  viewport.addEventListener("pointercancel", endDrag);

  const steps: Record<string, [number, number]> = { ArrowLeft: [PAN_STEP, 0], ArrowRight: [-PAN_STEP, 0], ArrowUp: [0, PAN_STEP], ArrowDown: [0, -PAN_STEP] };
  viewport.addEventListener("keydown", (ev) => {
    const d = steps[ev.key];
    if (!d) return;
    ev.preventDefault();
    setT({ ...t, tx: t.tx + d[0], ty: t.ty + d[1] });
  });

  const update = (r: SurfaceResult, at = Date.now()): void => {
    const items = Array.isArray(r.surface?.items) ? r.surface.items : [];
    const n = items.length;
    status.textContent = `${n} item${n === 1 ? "" : "s"} · read at ${new Date(at).toLocaleTimeString()} · ${deps.nested ? "artifacts render here" : "artifacts open in dash"}`;
    const seats = r.your_seats ?? [];
    title.replaceChildren(
      text(r.room?.text?.data?.room),
      ...(seats.length > 1
        ? [el("span", { class: "muted" }, ` ${seatsLine(seats)}`)]
        : [
          el("span", { class: "chip" }, text(r.room?.your_role)),
          el("span", { class: "muted" }, ` ${(r.room?.your_verbs ?? []).join(", ") || "read only"}`),
        ]),
    );
    const cursor = typeof r.surface?.cursor === "number" ? r.surface.cursor : null;
    if (cursor !== null && cursor === drawn) return;
    const had = boxes.length;
    const { boxes: next, lines } = layout(items);
    boxes = next;
    boards = new Map([...boards].filter(([key]) => items.some((e) => e.data.key === key && e.data.kind === "board")));
    const byKey = new Map(items.map((e) => [e.data.key, e] as const));
    frames.abort();
    frames = new AbortController();
    layer.replaceChildren(renderLines(lines), ...boxes.map((b) => renderCard(byKey.get(b.key)!, b, r.session_id, deps, at, frames.signal, boardAt)));
    drawn = cursor;
    if (had === 0) setT(fit(boxes, dims()));
  };

  const root = el("section", { class: "canvas-screen" },
    el("div", { class: "actions" }, title, rooms, refresh, fitButton, zoomIn, zoomOut),
    status,
    viewport,
  );
  update(first, now);
  return {
    root,
    update,
    fit: () => setT(fit(boxes, dims())),
    error: (message) => { status.textContent = message; },
    hasBoard: () => boards.size > 0,
    tasks: (tasks, seats) => {
      read = { tasks, seats };
      for (const b of boards.values()) b.update(tasks, seats);
    },
    tasksError: (message) => { for (const b of boards.values()) b.error(message); },
    transform: () => t,
  };
}
