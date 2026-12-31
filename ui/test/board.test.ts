// @vitest-environment jsdom
/** The board (ADR 0054): which move a column asks for, as which seat, and what the page sends and draws. */
import { afterEach, describe, expect, it } from "vitest";
import { COLUMNS, createBoard, moveFor, seatsFor, type BoardDeps } from "../src/board.js";
import { createPage, type Page } from "../src/page.js";
import type { ToolOutcome } from "../src/screen.js";
import type { TaskWire } from "../src/types.js";
import { boardFixture, surfaceFixture, taskFixture } from "./fixtures.js";

const settle = () => new Promise((r) => setTimeout(r, 0));
const seats = boardFixture().your_seats!;
const owner = { member_id: "m_build", name: "builder-2" };

const column = (root: HTMLElement, state: string) => root.querySelector<HTMLElement>(`[data-state=${state}]`)!;
const titles = (root: HTMLElement, state: string) => [...column(root, state).querySelectorAll(".task strong")].map((t) => t.textContent);
const cardOf = (root: HTMLElement, title: string) => [...root.querySelectorAll<HTMLElement>(".task")].find((c) => c.querySelector("strong")?.textContent === title)!;
const said = (root: HTMLElement) => root.querySelector(".board > p")?.textContent;
function drag(root: HTMLElement, title: string, to: string) {
  const card = cardOf(root, title);
  card.dispatchEvent(new Event("dragstart", { bubbles: true }));
  column(root, to).dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
  card.dispatchEvent(new Event("dragend", { bubbles: true }));
}
const submit = (root: HTMLElement, words: string) => {
  root.querySelector("textarea")!.value = words;
  root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
};

describe("moveFor", () => {
  it("knows one move per step the server has, and none that skips a gate", () => {
    const moves = COLUMNS.flatMap(([from]) => COLUMNS.map(([to]) => [from, to, moveFor(from, to)] as const)).filter(([, , m]) => m !== null);
    expect(moves.map(([from, to, m]) => `${from}>${to} ${m!.op}${m!.pass === undefined ? "" : ` ${m!.pass}`}`).sort()).toEqual([
      "claimed>done done", "claimed>open release", "claimed>parked park", "done>claimed verify false", "done>parked park",
      "done>verified verify true", "open>claimed claim", "open>parked park", "parked>open release",
    ]);
  });
});

describe("seatsFor", () => {
  const ids = (to: Parameters<typeof moveFor>[1], t: TaskWire) => seatsFor(moveFor(t.state, to)!, t, seats).map((s) => s.member_id);
  it("offers the owner for done and release, a verifier who is not the owner, and a planner for a park", () => {
    expect(ids("done", taskFixture("a", "claimed", { owner }))).toEqual(["m_build"]);
    expect(ids("open", taskFixture("a", "claimed", { owner }))).toEqual(["m_build"]);
    expect(ids("verified", taskFixture("a", "done", { owner }))).toEqual(["m_check"]);
    expect(ids("verified", taskFixture("a", "done", { owner: { member_id: "m_check", name: "verifier-3" } }))).toEqual([]);
    expect(ids("parked", taskFixture("a", "done", { owner }))).toEqual(["m_lead"]);
    expect(ids("open", taskFixture("a", "parked"))).toEqual(["m_lead"]);
  });
});

describe("createBoard", () => {
  type Sent = [string, string, string, string];
  function board(answer: () => Promise<string | null> = async () => null) {
    const sent: Sent[] = [];
    const move: BoardDeps["move"] = (t, s, m, words) => { sent.push([t.id, s.member_id, m.op, words]); return answer(); };
    const b = createBoard({ move });
    const root = document.createElement("div");
    root.append(b.root);
    return { b, root, sent };
  }

  it("draws each task in its state's column, peer words as text", () => {
    const { b, root } = board();
    b.update([taskFixture("one", "open"), taskFixture("two", "done", { owner, evidence: "<img src=x>" }), taskFixture("three", "parked", { note: "waiting on legal" })], seats);
    expect(COLUMNS.map(([s]) => titles(root, s))).toEqual([["one"], [], ["two"], [], ["three"]]);
    expect(root.querySelector("img")).toBeNull();
    expect(cardOf(root, "two").textContent).toContain("<img src=x>");
    expect(cardOf(root, "three").textContent).toContain("waiting on legal");
  });

  it("sends a drop at once when one seat fits and no words are needed", async () => {
    const { b, root, sent } = board();
    b.update([taskFixture("one", "claimed", { owner })], seats);
    drag(root, "one", "open");
    await settle();
    expect(sent).toEqual([["one", "m_build", "release", ""]]);
  });

  it("asks for the evidence before done, and which seat when several fit", async () => {
    const { b, root, sent } = board();
    b.update([taskFixture("one", "claimed", { owner }), taskFixture("two", "open")], seats);
    drag(root, "one", "done");
    expect(sent).toEqual([]);
    submit(root, "  ");
    expect(sent).toEqual([]);
    submit(root, "CI run 42 green");
    await settle();
    drag(root, "two", "claimed");
    const as = root.querySelector<HTMLSelectElement>("form select")!;
    expect([...as.options].map((o) => o.value)).toEqual(["m_lead", "m_build", "m_check"]);
    as.value = "m_build";
    root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    expect(sent).toEqual([["one", "m_build", "done", "CI run 42 green"], ["two", "m_build", "claim", ""]]);
  });

  it("refuses a drop that skips a gate, or that no seat of the reader's can make, and says why", () => {
    const { b, root, sent } = board();
    b.update([taskFixture("one", "open"), taskFixture("two", "done", { owner })], seats.slice(0, 1));
    drag(root, "one", "verified");
    expect(said(root)).toBe("This task is open; it does not move straight to verified.");
    drag(root, "two", "verified");
    expect(said(root)).toContain("holds verify");
    expect(sent).toEqual([]);
    expect([...cardOf(root, "two").querySelectorAll("option")].map((o) => o.textContent)).toEqual(["Move to…", "Parked"]);
  });

  it("keeps a form open while new tasks arrive, and draws them once it closes", () => {
    const { b, root } = board();
    b.update([taskFixture("one", "open")], seats);
    drag(root, "one", "parked");
    root.querySelector("textarea")!.value = "half a rea";
    b.update([taskFixture("one", "open"), taskFixture("two", "open")], seats);
    expect(root.querySelector("textarea")?.value).toBe("half a rea");
    [...root.querySelectorAll("button")].find((x) => x.textContent === "Cancel")!.click();
    expect(titles(root, "open")).toEqual(["one", "two"]);
  });

  it("shows the server's refusal, and drops a read error once a read lands", async () => {
    const { b, root } = board(async () => "stale: task one changed since you read it.");
    b.error("Tasks not read: offline");
    expect(said(root)).toContain("offline");
    b.update([taskFixture("one", "claimed", { owner })], seats);
    expect(said(root)).toBe("");
    drag(root, "one", "open");
    await settle();
    expect(said(root)).toContain("stale");
    b.update([taskFixture("one", "open")], seats);
    expect(said(root)).toContain("stale");
  });
});

describe("a board on the page", () => {
  let pages: Page[] = [];
  afterEach(() => { for (const p of pages.splice(0)) p.stop(); document.body.replaceChildren(); });

  function host(answer: (name: string, args: Record<string, unknown>) => ToolOutcome) {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const root = document.createElement("div");
    document.body.append(root);
    const page = createPage({
      root, sendMessage: () => undefined, openLink: () => {}, nestedFrames: Promise.resolve(true), visible: () => true,
      callTool: async (name, args) => { calls.push({ name, args }); return answer(name, args); },
    });
    pages.push(page);
    return { page, root, calls };
  }

  it("reads the tasks beside a surface with a board, and never beside one without", async () => {
    const h = host(() => ({ structuredContent: { tasks: [taskFixture("one", "open")] } }));
    h.page.render({ structuredContent: surfaceFixture() });
    await settle();
    expect(h.calls).toEqual([]);
    const withBoard = boardFixture(); withBoard.surface.cursor = 10;
    h.page.render({ structuredContent: withBoard });
    await settle();
    expect(h.calls).toEqual([{ name: "bellman_task", args: { session_id: "qs_1", member_id: "m_lead", op: "list" } }]);
    expect(titles(h.root, "open")).toEqual(["one"]);
  });

  it("moves a dragged card with bellman_task and draws what the room then holds", async () => {
    let state = "claimed";
    const h = host((_name, args) => {
      if (args.op === "park") { state = "parked"; return { structuredContent: { task: taskFixture("one", state) } }; }
      return { structuredContent: { tasks: [taskFixture("one", state, { owner: state === "claimed" ? owner : null })] } };
    });
    h.page.render({ structuredContent: boardFixture() });
    await settle();
    drag(h.root, "one", "parked");
    submit(h.root, "not this month");
    await settle();
    expect(h.calls.map((c) => c.args.op)).toEqual(["list", "park", "list"]);
    expect(h.calls[1].args).toEqual({ session_id: "qs_1", member_id: "m_lead", op: "park", id: "one", rev: 1, text: "not this month" });
    expect(titles(h.root, "parked")).toEqual(["one"]);
  });

  it("reads the surface again for the reader's seats when a bellman_confirm result names none", async () => {
    const joined = boardFixture(); delete joined.your_seats;
    const h = host((name) => (name === "bellman_surface" ? { structuredContent: boardFixture() } : { structuredContent: { tasks: [] } }));
    h.page.render({ structuredContent: joined });
    await settle(); await settle();
    expect(h.calls.map((c) => c.name)).toEqual(["bellman_surface", "bellman_task"]);
    expect(said(h.root)).toContain("No tasks yet");
  });
});
