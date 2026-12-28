/** `bellman work` and `bellman factory` (ADR 0056): the rules they hold, and a task built and verified in a real git repository against a real server. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { factory, parseFactoryArgs, seatCommand, type CrewDeps } from "../src/client/crew.js";
import { commandEnv, runCommand } from "../src/client/run-command.js";
import { claudeArgs, outsidePaths, parseEvidence, parseWorkArgs, work, type RunResult, type WorkDeps, type WorkPlan } from "../src/client/work.js";
import type { Task } from "../src/room/tasks.js";
import { DEV_KEY, Harness, type Peer } from "./helpers/harness.js";
import { brief } from "./helpers/fixtures.js";

const clientOf = (peer: Peer) => (peer as unknown as { client: Client }).client;
const plan = (args: string[]) => parseWorkArgs(args) as WorkPlan;

describe("work's arguments", () => {
  it("needs a role and a check, and refuses what it does not know", () => {
    expect(parseWorkArgs(["builder"])).toMatch(/--check is required/);
    expect(parseWorkArgs(["lead", "--check", "true"])).toMatch(/builder or verifier/);
    expect(parseWorkArgs(["builder", "--check", "true", "--yolo"])).toBe("work does not take --yolo");
    expect(parseWorkArgs(["builder", "--check", "true", "--base", "-x"])).toMatch(/--base takes/);
    expect(parseWorkArgs(["builder", "--check", "true", "--minutes", "0"])).toMatch(/--minutes/);
    expect(plan(["builder", "--check=npm test", "--pr", "--allow-host", "a.com, b.com"])).toMatchObject({ check: "npm test", pr: true, hosts: ["a.com", "b.com"], sandbox: true, anyAuthor: false });
  });

  it("runs the agent hermetic: no settings of the person's, a sandboxed shell, edits held to the checkout", () => {
    const args = claudeArgs(plan(["builder", "--check", "true"]), "/w/t", "/r/.git");
    expect(args).toEqual(expect.arrayContaining(["--restricted", "--strict-mcp-config", "dontAsk", "Edit(//w/t/**)"]));
    expect(args.slice(args.indexOf("--allowedTools"))).not.toContain("Bash");
    const { sandbox } = JSON.parse(args[args.indexOf("--settings") + 1]);
    expect(sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { denyWrite: ["/r/.git"] }, network: { allowedDomains: [] } });
    expect(claudeArgs(plan(["builder", "--check", "true", "--no-sandbox"]), "/w/t", "/r/.git").at(-1)).toBe("Bash");
  });
});

describe("what a worker reads and runs", () => {
  it("takes evidence only as full commits and a branch of its own naming", () => {
    const sha = "a".repeat(40);
    expect(parseEvidence(`commit ${sha}\nbase ${sha}\nbranch bellman/t-abcdef\nok`)).toEqual({ commit: sha, base: sha, branch: "bellman/t-abcdef" });
    expect(parseEvidence(`commit --upload-pack=x\nbase ${sha}\nbranch bellman/t-abcdef`)).toBeNull();
    expect(parseEvidence(`commit ${sha}\nbase ${sha}\nbranch main`)).toBeNull();
    expect(parseEvidence(null)).toBeNull();
  });

  it("names the files outside a brief's paths, by whole segment", () => {
    expect(outsidePaths(["/src/api"], ["src/api/a.ts", "src/apix.ts", "README.md"])).toEqual(["src/apix.ts", "README.md"]);
    expect(outsidePaths([], ["a"])).toEqual([]);
  });

  it("keeps Bellman's and GitHub's credentials from what it runs, and kills what outlasts its time", async () => {
    expect(commandEnv({ PATH: "/bin", BELLMAN_KEY: "k", BELLMAN_JOIN_CODE: "c", GH_TOKEN: "t" }, false)).toEqual({ PATH: "/bin" });
    expect(commandEnv({ GH_TOKEN: "t" }, true)).toEqual({ GH_TOKEN: "t" });
    const started = Date.now();
    expect(await runCommand("sh", ["-c", "sleep 30 & sleep 30"], { cwd: "/", timeoutMs: 200 })).toMatchObject({ timedOut: true });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect((await runCommand("sh", ["-c", "sleep 30 & cat"], { cwd: "/", input: "hi" })).stdout).toBe("hi");
    expect((await runCommand("true", [], { cwd: "/no/such/dir" })).status).toBeNull();
  });
});

describe("a factory in a git repository", () => {
  let h: Harness;
  let tmp: string;
  let repo: string;
  let lead: Peer;
  let ids: { session_id: string; member_id: string };
  let log: string[];
  /** bellman_start's own code, which is the default role's. */
  let builderCode: string;

  const git = async (cwd: string, ...args: string[]) => {
    const r = await runCommand("git", args, { cwd });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };

  beforeEach(async () => {
    h = new Harness();
    log = [];
    tmp = mkdtempSync(join(tmpdir(), "bellman-work-"));
    repo = join(tmp, "app");
    mkdirSync(repo);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.email", "t@example.com");
    await git(repo, "config", "user.name", "T");
    writeFileSync(join(repo, "README.md"), "app\n");
    await git(repo, "add", "-A");
    await git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "start");
    lead = await h.connect(DEV_KEY.jesse);
    const r = await lead.call("bellman_start", { manifest: { room: "f", preset: "team" }, brief: brief() });
    ids = { session_id: String(r.data.session_id), member_id: String(r.data.member_id) };
    builderCode = String(r.data.join_code);
  });
  afterEach(async () => {
    await h.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const code = async (role: string) => {
    const r = await lead.call("bellman_invite", { ...ids, role });
    expect(r.isError, r.text).toBe(false);
    return String(r.data.join_code);
  };
  const create = async (over: Record<string, unknown> = {}) => {
    const r = await lead.call("bellman_task", { ...ids, op: "create", brief: { title: "Say hello", task: "Write hello.txt", output: "hello.txt", done_when: "it says hello", paths: ["hello.txt"], ...over } });
    expect(r.isError, r.text).toBe(false);
    return (r.data.task as { id: string }).id;
  };
  const read = async (id: string) => {
    const r = await lead.call("bellman_task", { ...ids, op: "list" });
    return (r.data.tasks as { id: string; task: { data: Task } }[]).find((t) => t.id === id)!.task.data;
  };

  /** Claude Code's stand-in: `act` edits the checkout and gives the run's JSON. */
  type Act = (cwd: string, packet: string, args: string[]) => Record<string, unknown> | void;
  const run = async (args: string[], act: Act, over: Partial<WorkDeps> = {}) => {
    const deps: WorkDeps = {
      connect: async () => clientOf(await h.connect(DEV_KEY.jesse)) as never,
      run: async (command, argv, options): Promise<RunResult> => {
        if (command !== "claude") return runCommand(command, argv, options);
        const out = act(options.cwd, options.input ?? "", argv);
        return { status: 0, stdout: JSON.stringify({ is_error: false, subtype: "success", result: "ok", total_cost_usd: 0.5, ...out }), stderr: "", timedOut: false };
      },
      readText: (path) => { try { return readFileSync(path, "utf8"); } catch { return null; } },
      writeText: (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); },
      joinCode: undefined,
      cwd: repo,
      sleep: async () => undefined,
      every: () => () => undefined,
      out: (line) => log.push(line),
      err: (line) => log.push(`ERR ${line}`),
      ...over,
    };
    return work([...args, "--once"], deps);
  };
  const CHECK = ["--check", "grep -q hello hello.txt"];

  it("builds a task to its check, sends it back on a fail, and verifies the rework on a clean checkout", async () => {
    const id = await create();
    const packets: string[] = [];
    // The first run gets it wrong and says it is right; the check decides.
    expect(await run(["builder", ...CHECK], (cwd, packet) => {
      packets.push(packet);
      writeFileSync(join(cwd, "hello.txt"), packets.length === 1 ? "goodbye\n" : "hello\n");
    }, { joinCode: builderCode }), log.join("\n")).toBe(0);
    expect(packets).toHaveLength(2);
    expect(packets[1]).toContain("exited 1");
    let t = await read(id);
    expect(t).toMatchObject({ state: "done", created_by: { member_id: ids.member_id } });
    const first = parseEvidence(t.evidence)!;
    expect(first.branch).toBe(`bellman/${id}`);
    expect(await git(repo, "show", `${first.commit}:hello.txt`)).toBe("hello");
    // The person's own checkout is untouched.
    expect(await git(repo, "status", "--porcelain")).toBe("");
    expect(await git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");

    const verifier = ["verifier", ...CHECK];
    expect(await run(verifier, (cwd, packet, args) => {
      expect(args).toContain("--json-schema");
      expect(packet).toContain(first.commit);
      expect(readFileSync(join(cwd, "hello.txt"), "utf8")).toBe("hello\n");
      return { structured_output: { pass: false, findings: "It must greet the world." } };
    }, { joinCode: await code("verifier") }), log.join("\n")).toBe(0);
    expect(await read(id)).toMatchObject({ state: "claimed", note: "It must greet the world." });

    // The builder starts again with no code: its seat is the one it held, and the note is its feedback.
    expect(await run(["builder", ...CHECK], (cwd, packet) => {
      expect(packet).toContain("It must greet the world.");
      writeFileSync(join(cwd, "hello.txt"), "hello world\n");
    }), log.join("\n")).toBe(0);
    expect(await run(verifier, () => ({ structured_output: { pass: true, findings: "It greets the world." } }))).toBe(0);
    t = await read(id);
    expect(t.state).toBe("verified");
    expect(t.note).toContain("It greets the world.");
    expect(await git(repo, "worktree", "list")).not.toContain("-verify");
  });

  it("gives a task back when its attempts are used up, and does not take it again", async () => {
    const id = await create();
    let runs = 0;
    const act: Act = () => void runs++;
    expect(await run(["builder", ...CHECK, "--attempts", "2"], act, { joinCode: builderCode }), log.join("\n")).toBe(0);
    expect(runs).toBe(2);
    expect(await read(id)).toMatchObject({ state: "open", owner: null });
    expect(await run(["builder", ...CHECK, "--attempts", "2"], act)).toBe(0);
    expect(runs).toBe(2);
    const said = await lead.call("bellman_sync", { ...ids, since_cursor: 0 });
    expect(JSON.stringify(said.data.events)).toContain("Nothing was changed");
  });

  it("fails a commit whose check does not pass on a clean checkout, with no session run", async () => {
    const id = await create();
    // An ignored file passes the check in the builder's worktree and is not in the commit.
    await run(["builder", "--check", "test -f hello.txt"], (cwd) => {
      writeFileSync(join(cwd, ".gitignore"), "hello.txt\n");
      writeFileSync(join(cwd, "hello.txt"), "hello\n");
    }, { joinCode: builderCode });
    expect((await read(id)).state).toBe("done");
    expect((await read(id)).evidence).toContain("outside the brief's paths: .gitignore");
    await run(["verifier", "--check", "test -f hello.txt"], () => { throw new Error("no session should run"); }, { joinCode: await code("verifier") });
    expect(await read(id)).toMatchObject({ state: "claimed", note: expect.stringContaining("clean checkout") });
  });

  it("leaves another person's task alone unless told otherwise", async () => {
    // The lead seat is one, so the listing stands in for a task another account's seat wrote.
    const id = await create();
    const other = { member_id: "m_other", name: "lead-9" };
    const client = clientOf(await h.connect(DEV_KEY.jesse));
    const connect = async () => ({
      callTool: async (p: { name: string; arguments?: Record<string, unknown> }) => {
        const r = await client.callTool(p) as { structuredContent?: { tasks?: { task: { data: Task } }[] } };
        for (const t of p.name === "bellman_task" ? r.structuredContent?.tasks ?? [] : []) t.task.data.created_by = other;
        return r;
      },
      close: async () => undefined,
    }) as never;
    const act: Act = (cwd) => writeFileSync(join(cwd, "hello.txt"), "hello\n");
    await run(["builder", ...CHECK], () => { throw new Error("no session should run"); }, { connect, joinCode: builderCode });
    expect((await read(id)).state).toBe("open");
    expect(log.join("\n")).toContain("not yours");
    await run(["builder", ...CHECK, "--any-author"], act, { connect });
    expect((await read(id)).state).toBe("done");
  });

  it("stops, and keeps the attempt, when Claude Code itself cannot run", async () => {
    const id = await create();
    expect(await run(["builder", ...CHECK], () => ({ is_error: true, result: "not signed in" }), { joinCode: builderCode })).toBe(1);
    expect(log.at(-1)).toContain("not signed in");
    // Still claimed by the seat, which takes it up when it starts again.
    expect((await read(id)).state).toBe("claimed");
    expect(await run(["builder", ...CHECK, "--attempts", "1"], (cwd) => writeFileSync(join(cwd, "hello.txt"), "hello\n"))).toBe(0);
    expect((await read(id)).state).toBe("done");
  });

  it("refuses a code for another seat, and a start with neither a code nor a saved seat", async () => {
    expect(await run(["builder", ...CHECK], () => undefined, { joinCode: await code("reader") })).toBe(1);
    expect(log.at(-1)).toContain("reader seat");
    expect(await run(["builder", ...CHECK], () => undefined)).toBe(1);
    expect(log.at(-1)).toContain("BELLMAN_JOIN_CODE");
  });
});

describe("bellman factory", () => {
  it("is a lead and two workers that carry the check", () => {
    expect(parseFactoryArgs(["--check", "npm test", "--pr"], "/src/app")).toMatchObject({ room: "app factory", seats: ["lead", "builder", "verifier"], worktree: false, work: ["--check", "npm test", "--pr"] });
    expect(parseFactoryArgs(["shop", "--check", "npm test"], "/src/app")).toMatchObject({ room: "shop" });
    expect(parseFactoryArgs([], "/src/app")).toMatch(/--check is required/);
    expect(parseFactoryArgs(["--check", "x", "--yolo"], "/src/app")).toBe("factory does not take --yolo");
    expect(seatCommand({ role: "builder", window: "builder-1", dir: "/a", code: "BELL-1", prompt: "", work: ["--check", "npm test"] })).toBe("cd /a && BELLMAN_JOIN_CODE=BELL-1 bellman work builder --check 'npm test'");
  });

  it("starts an interactive lead and unattended workers, each in the repository", async () => {
    const h = new Harness();
    const out: string[] = [];
    let t = 0;
    const deps: CrewDeps = {
      connect: async () => clientOf(await h.connect(DEV_KEY.jesse)) as never,
      exec: () => ({ status: 0, stdout: "/src/app\n" }),
      cwd: "/src/app",
      now: () => (t++ === 0 ? 0 : Number.MAX_SAFE_INTEGER),
      out: (line) => out.push(line),
      err: (line) => out.push(`ERR ${line}`),
    };
    expect(await factory(["--check", "npm test", "--print"], deps)).toBe(0);
    const seats = out.filter((l) => l.includes("BELLMAN_JOIN_CODE="));
    expect(seats).toHaveLength(3);
    expect(seats[0]).toMatch(/claude 'You hold the lead seat/);
    expect(seats[1]).toMatch(/cd \/src\/app && .* bellman work builder --check 'npm test'$/);
    expect(seats[2]).toMatch(/bellman work verifier --check 'npm test'$/);
    await h.close();
  });
});
