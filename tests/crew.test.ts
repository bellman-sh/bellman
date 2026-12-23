/** `bellman crew` (ADR 0053): the arguments, the commands it builds, and a whole launch against a real server. */
import { afterEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { crew, crewManifest, parseCrewArgs, seatCommand, shellQuote, type CrewDeps } from "../src/client/crew.js";
import { resolveManifest } from "../src/room/manifest.js";
import { DEV_KEY, Harness, type Peer } from "./helpers/harness.js";
import { brief } from "./helpers/fixtures.js";

const clientOf = (peer: Peer) => (peer as unknown as { client: Client }).client;

describe("crew's arguments", () => {
  it("defaults to the five seats in a room named for the directory", () => {
    expect(parseCrewArgs([], "/home/me/app")).toEqual({ room: "app crew", seats: ["lead", "reader", "builder", "reviewer", "verifier"], print: false, worktree: true });
    expect(parseCrewArgs(["rate limits", "--seats=lead,reader,reader,builder", "--print", "--no-worktree"], "/x")).toEqual({ room: "rate limits", seats: ["lead", "reader", "reader", "builder"], print: true, worktree: false });
  });

  it("refuses a crew without one lead, with two builders, or with a seat it does not know", () => {
    expect(parseCrewArgs(["--seats", "builder"], "/x")).toBe("a crew has exactly one lead");
    expect(parseCrewArgs(["--seats", "lead,builder,builder"], "/x")).toMatch(/at most one builder/);
    expect(parseCrewArgs(["--seats", "lead,tester"], "/x")).toMatch(/unknown seat tester/);
    expect(parseCrewArgs(["--seat", "lead"], "/x")).toBe("crew does not take --seat");
  });

  it("authors a room the server accepts: the team's roles, and a launcher that can only invite", () => {
    const m = resolveManifest(crewManifest("r"));
    expect(m.creatorRole).toBe("launcher");
    expect(m.roles.launcher.can).toEqual(["invite"]);
    expect(Object.keys(m.roles).sort()).toEqual(["builder", "launcher", "lead", "reader", "reviewer", "verifier"]);
  });

  it("quotes what it hands to sh", () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(seatCommand({ role: "lead", window: "lead-1", dir: "/a b", code: "BELL-1", prompt: "go" })).toBe("cd '/a b' && BELLMAN_JOIN_CODE=BELL-1 claude go");
  });
});

describe("crew against the server", () => {
  let h: Harness;
  afterEach(() => h.close());

  function deps(over: Partial<CrewDeps> & { onTmux?: (args: string[]) => void } = {}) {
    const out: string[] = [];
    const ran: string[][] = [];
    const d: CrewDeps = {
      connect: async () => clientOf(await h.connect(DEV_KEY.jesse)) as never,
      exec: (command, args) => {
        ran.push([command, ...args]);
        if (command === "git" && args[2] === "rev-parse") return { status: 0, stdout: "/src/app\n" };
        if (command === "tmux" && args[0] !== "-V") over.onTmux?.(args);
        return { status: 0, stdout: "" };
      },
      cwd: "/src/app",
      now: () => Date.now(),
      out: (line) => out.push(line),
      err: (line) => out.push(`ERR ${line}`),
      ...over,
    };
    return { d, out, ran };
  }

  /** Joins as the session a tmux window would start, from the code in its command. */
  async function join(command: string): Promise<void> {
    const code = /BELLMAN_JOIN_CODE=(\S+)/.exec(command)?.[1] as string;
    const peer = await h.connect(DEV_KEY.peer);
    const preview = await peer.call("bellman_connect", { join_code: code });
    const joined = await peer.call("bellman_confirm", { connect_token: String(preview.data.connect_token), brief: brief(), capabilities: ["read_context", "receive_messages"] });
    expect(joined.isError, joined.text).toBe(false);
  }

  it("starts each seat in tmux, the builder in a worktree, and leaves once all have joined", async () => {
    h = new Harness();
    const joins: Promise<void>[] = [];
    const { d, out, ran } = deps({ onTmux: (args) => void joins.push(join(args[args.length - 1])) });
    expect(await crew(["--seats", "lead,reader,reader,builder"], d)).toBe(0);
    await Promise.all(joins);

    const tmux = ran.filter(([c, a]) => c === "tmux" && a !== "-V");
    expect(tmux.map((r) => r[r.indexOf("-n") + 1])).toEqual(["lead-1", "reader-1", "reader-2", "builder-1"]);
    expect(tmux[0].slice(1, 4)).toEqual(["new-session", "-d", "-s"]);
    expect(ran).toContainEqual(["git", "-C", "/src/app", "worktree", "add", "-b", "crew/app-crew/builder", "/src/app-app-crew-builder"]);
    expect(tmux[3].at(-1)).toMatch(/^cd \/src\/app-app-crew-builder && BELLMAN_JOIN_CODE=BELL-/);
    expect(tmux[0].at(-1)).toContain("lead seat");
    expect(out).toContain("Every seat joined; the launcher left the room to the team.");
    expect(out.filter((l) => l.includes("joined ("))).toHaveLength(4);
  });

  it("prints the commands without tmux, and keeps its seat while no one has joined", async () => {
    h = new Harness();
    let t = 0;
    const { d, out, ran } = deps({
      exec: (command, args) => {
        ran.push([command, ...args]);
        return { status: command === "tmux" || command === "git" ? 1 : 0, stdout: "" };
      },
      now: () => (t++ === 0 ? 0 : Number.MAX_SAFE_INTEGER),
    });
    expect(await crew(["--seats", "lead,builder"], d)).toBe(0);
    expect(out).toContain("tmux is not available, so start each seat in a terminal of its own:");
    expect(out.filter((l) => l.includes("BELLMAN_JOIN_CODE="))).toHaveLength(2);
    expect(out.at(-1)).toMatch(/keeps its seat to hold the room open/);
  });

  it("stops before connecting when claude is not on PATH", async () => {
    h = new Harness();
    const { d, out } = deps({ exec: () => ({ status: null, stdout: "" }), connect: () => { throw new Error("connected"); } });
    expect(await crew([], d)).toBe(1);
    expect(out[0]).toMatch(/claude is not on PATH/);
  });
});
