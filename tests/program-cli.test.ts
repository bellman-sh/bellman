/** `bellman program` (ADR 0055) against fakes: what it asks the server for, and what it prints. */
import { describe, expect, it } from "vitest";
import { parseProgramArgs, program, type ProgramDeps } from "../src/client/program.js";

function fake(answer: Response, token: string | undefined = "tok") {
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps: ProgramDeps = {
    serverUrl: "https://mcp.example.test/mcp", token: async () => token,
    fetch: async (url, init) => { calls.push({ url, ...init }); return answer; },
    out: (l) => out.push(l), err: (l) => err.push(l),
  };
  return { deps, calls, out, err };
}

describe("bellman program", () => {
  it("adds a program and prints its URL, its key and how to end it", async () => {
    const f = fake(Response.json({ key: "bprog_k", member_id: "m_1", name: "peer_b-2", messages_url: "https://mcp.example.test/rooms/qs_1/messages" }, { status: 201 }));
    expect(await program(["add", "qs_1", "--name", "Per Gram", "--role=peer_b"], f.deps)).toBe(0);
    expect(f.calls[0]).toMatchObject({ url: "https://mcp.example.test/rooms/qs_1/programs", method: "POST", headers: { authorization: "Bearer tok" } });
    expect(JSON.parse(f.calls[0].body!)).toEqual({ name: "Per Gram", role: "peer_b" });
    const text = f.out.join("\n");
    for (const part of ["bprog_k", "/rooms/qs_1/messages", "bellman program remove qs_1 m_1"]) expect(text).toContain(part);
  });

  it("removes one", async () => {
    const f = fake(new Response(null, { status: 204 }));
    expect(await program(["remove", "qs_1", "m_1"], f.deps)).toBe(0);
    expect(f.calls[0]).toMatchObject({ url: "https://mcp.example.test/rooms/qs_1/programs/m_1", method: "DELETE" });
  });

  it("says the server's reason, and that it is not signed in", async () => {
    const refused = fake(Response.json({ error: "forbidden", error_description: "no seat" }, { status: 403 }));
    expect(await program(["add", "qs_1", "--name", "x"], refused.deps)).toBe(1);
    expect(refused.err.join()).toContain("no seat");
    const out = fake(Response.json({}));
    out.deps.token = async () => undefined;
    expect(await program(["add", "qs_1", "--name", "x"], out.deps)).toBe(1);
    expect(out.calls).toEqual([]);
  });

  it.each([[[]], [["list"]], [["add"]], [["add", "qs_1"]], [["add", "qs_1", "--name"]], [["add", "a", "b", "--name", "x"]], [["remove", "qs_1"]], [["remove", "qs_1", "m_1", "--name", "x"]]])(
    "refuses %j", (args) => { expect(typeof parseProgramArgs(args)).toBe("string"); });
});
