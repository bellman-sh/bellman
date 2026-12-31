/** What the model in tla/factory found in an unattended line of workers (ADR 0056), each as it would happen. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FactoryLine, WORKERS, dice, versionIn, type Gate, type MoveOutcome, type RunOutcome, type WorkerName } from "./helpers/factory-line.js";

const line = () => new FactoryLine().open();
const gate = (l: FactoryLine, who: WorkerName, at: Gate["at"]) => {
  const g = l.stations[who].gate;
  expect(g?.at, l.log.join("\n")).toBe(at);
  return g!;
};
const run = (l: FactoryLine, who: WorkerName, outcome: RunOutcome) => (gate(l, who, "run") as Extract<Gate, { at: "run" }>).go(outcome);
const move = (l: FactoryLine, who: WorkerName, outcome: MoveOutcome = "arrives") => (gate(l, who, "move") as Extract<Gate, { at: "move" }>).go(outcome);

/** The builder claims the task, or takes up what it holds, and reports it done. */
async function build(l: FactoryLine): Promise<void> {
  await l.start("builder");
  if ((await l.task()).state === "open") await move(l, "builder");
  await run(l, "builder", "pass");
  await move(l, "builder");
}

describe("a line of unattended workers", () => {
  it("does not verify a commit that no verifier judged", async () => {
    const l = await line();
    await build(l);
    await l.start("v1"); // It looks at commit 1, for as long as a run takes.
    await l.start("v2");
    await run(l, "v2", "fail");
    await move(l, "v2");
    await build(l);
    expect(versionIn((await l.task()).evidence)).toBe(2);
    await run(l, "v1", "pass"); // About commit 1.
    await move(l, "v1");
    expect(await l.task()).toMatchObject({ state: "done", verified_by: null });
  });

  it("does not send a commit back for what was wrong with the one before", async () => {
    const l = await line();
    await build(l);
    await l.start("v1");
    await l.start("v2");
    await run(l, "v2", "fail");
    await move(l, "v2");
    await build(l);
    await run(l, "v1", "fail");
    await move(l, "v1");
    expect((await l.task()).state).toBe("done");
  });

  for (const lost of ["lost before", "lost after"] as const) {
    it(`does not build again what is finished, when the connection drops as it says so (${lost})`, async () => {
      const l = await line();
      await l.start("builder");
      await move(l, "builder");
      await run(l, "builder", "pass");
      await move(l, "builder", lost);
      if (!l.stations.builder.running) await l.start("builder");
      while (l.stations.builder.gate) await move(l, "builder"); // Never a run.
      expect(await l.task()).toMatchObject({ state: "done" });
      expect(l.made).toBe(1);
      expect(l.said.join("\n")).not.toContain("not recorded");
    });

    it(`does not judge a commit again, when the connection drops as it gives its verdict (${lost})`, async () => {
      const l = await line();
      await build(l);
      await l.start("v1");
      await run(l, "v1", "pass");
      await move(l, "v1", lost);
      if (!l.stations.v1.running) await l.start("v1");
      while (l.stations.v1.gate) await move(l, "v1");
      expect(await l.task()).toMatchObject({ state: "verified", verified_by: { member_id: "m_v1" } });
      expect(l.said.join("\n")).not.toContain("not recorded");
    });
  }
});

/**
 * A random walk: workers start, run, tell the room, lose messages and are killed, and the lead parks the task and
 * brings it back. Each line says what happened and how the task and the workers stood after it, in the model's words.
 */
async function walk(seed: number, length = 45) {
  const roll = dice(seed);
  const l = await line();
  let trouble = 0;
  /** The revision each worker last looked at: it isn't started again until there is something new. */
  const looked: Partial<Record<WorkerName, number>> = {};
  const log: Record<string, unknown>[] = [];
  const note = async (act: string, who = "") => {
    const t = await l.task();
    const owes = (w: WorkerName) => {
      const move = l.stations[w].saved.owed?.move as { op: string; pass?: boolean } | undefined;
      return !move ? "none" : move.op === "verify" ? (move.pass ? "pass" : "fail") : move.op;
    };
    log.push({
      act, who, state: t.state, rev: t.rev, commit: versionIn(t.evidence), made: l.made,
      by: Object.values(l.stations).find((s) => s.memberId === t.verified_by?.member_id)?.name ?? "nobody",
      owes: Object.fromEntries(WORKERS.map((w) => [w, owes(w)])),
      runs: Object.fromEntries(WORKERS.map((w) => [w, l.stations[w].gate?.at === "run"])),
    });
  };
  await note("Open");
  while (log.length < length) {
    const { state, rev } = await l.task();
    const can: [string, WorkerName | "", () => Promise<unknown>][] = [];
    for (const who of WORKERS) {
      const s = l.stations[who];
      if (!s.running && (looked[who] !== rev || s.saved.owed)) can.push(["Start", who, () => (looked[who] = rev, l.start(who))]);
      const g = s.gate;
      if (g?.at === "run") {
        can.push([who === "builder" ? "Built" : "JudgePass", who, () => g.go("pass")], [who === "builder" ? "NotBuilt" : "JudgeFail", who, () => g.go("fail")]);
      }
      if (g?.at === "move") {
        const act = g.op === "claim" ? "Claim" : "Tell";
        can.push([act, who, () => g.go("arrives")], [act, who, () => g.go("arrives")]);
        if (roll(3) === 0) can.push([`${act}Lost`, who, () => g.go("lost before")], [`${act}AnswerLost`, who, () => g.go("lost after")]);
      }
      if (g && roll(5) === 0) can.push(["Killed", who, async () => { l.kill(who); delete looked[who]; }]);
    }
    if (state === "parked") can.push(["Unpark", "", () => l.lead("release")]);
    else if (state !== "verified" && trouble < 3 && roll(6) === 0) can.push(["Park", "", () => l.lead("park").then(() => trouble++)]);
    if (can.length === 0) break;
    const [act, who, go] = can[roll(can.length)];
    await go();
    await note(act, who);
  }
  return log;
}

it("keeps to its model on random walks", async () => {
  // tla/record-steps.sh sets this: the steps go where tla/check.py reads them.
  const dir = process.env.TLA_DIR && join(process.env.TLA_DIR, "factory", "steps");
  if (dir) mkdirSync(dir, { recursive: true });
  for (let seed = 1; seed <= 60; seed++) {
    const log = await walk(seed);
    if (dir) writeFileSync(join(dir, `walk-${seed}.jsonl`), log.map((s) => `${JSON.stringify(s)}\n`).join(""));
    const end = log.at(-1)!;
    if (end.state === "verified") expect(end.commit).toBeGreaterThan(0);
  }
});
