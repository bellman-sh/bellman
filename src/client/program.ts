/**
 * `bellman program`: give a program that is not an agent a seat in one private room and a key for it (ADR 0055), or take
 * them away. It is a command and not a tool so that the key is printed to a person's terminal and never passes through a
 * model's context or a transcript.
 *
 * Every side effect arrives in `ProgramDeps`, so tests/program-cli.test.ts drives it against fakes.
 */
export const PROGRAM_USAGE = [
  "Usage: bellman program add <room id> --name <program> [--role <role>]",
  "       bellman program remove <room id> <member id>",
  "",
  "  add     seat a program in a private room you can invite to, and print its key once",
  "  remove  take the program's seat away, which ends its key at once",
];

export interface ProgramDeps {
  /** The MCP endpoint; the room routes are on its origin. */
  serverUrl: string;
  /** The signed-in account's bearer token, or undefined when there is none to be had. */
  token(serverUrl: string): Promise<string | undefined>;
  fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Response>;
  out(line: string): void;
  err(line: string): void;
}

type Ask = { op: "add"; room: string; name: string; role?: string } | { op: "remove"; room: string; member: string };

/** The arguments, or the reason they are refused. */
export function parseProgramArgs(args: string[]): Ask | string {
  const [op, ...rest] = args;
  if (op !== "add" && op !== "remove") return op === undefined ? "say add or remove" : `unknown action "${op}"`;
  const words: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const flag = /^--(name|role)(?:=(.*))?$/.exec(rest[i]);
    if (flag && op === "add") {
      const value = flag[2] ?? rest[++i];
      if (!value) return `--${flag[1]} needs a value`;
      flags[flag[1]] = value;
    } else if (rest[i].startsWith("-")) return `program ${op} does not take ${rest[i]}`;
    else words.push(rest[i]);
  }
  if (op === "remove") return words.length === 2 ? { op, room: words[0], member: words[1] } : "remove takes a room id and a member id";
  if (words.length !== 1) return "add takes one room id";
  if (!flags.name) return "add needs --name, what the room calls the program";
  return { op, room: words[0], name: flags.name, ...(flags.role ? { role: flags.role } : {}) };
}

export async function program(args: string[], deps: ProgramDeps): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    for (const line of PROGRAM_USAGE) deps.out(line);
    return 0;
  }
  const ask = parseProgramArgs(args);
  if (typeof ask === "string") {
    deps.err(`bellman program: ${ask}`);
    for (const line of PROGRAM_USAGE) deps.err(line);
    return 1;
  }
  const token = await deps.token(deps.serverUrl);
  if (!token) {
    deps.err("bellman program: not signed in.");
    return 1;
  }
  const programs = `${new URL(deps.serverUrl).origin}/rooms/${encodeURIComponent(ask.room)}/programs`;
  const headers = { authorization: `Bearer ${token}` };
  const res = ask.op === "add"
    ? await deps.fetch(programs, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ name: ask.name, ...(ask.role ? { role: ask.role } : {}) }),
    })
    : await deps.fetch(`${programs}/${encodeURIComponent(ask.member)}`, { method: "DELETE", headers });
  if (!res.ok) {
    const why = (await res.json().catch(() => null)) as { error_description?: string } | null;
    deps.err(`bellman program: ${why?.error_description ?? `the server answered ${res.status}`}`);
    return 1;
  }
  if (ask.op === "remove") {
    deps.out("Removed. Its key no longer works.");
    return 0;
  }
  const made = (await res.json()) as { key: string; member_id: string; name: string; messages_url: string };
  deps.out(`${ask.name} is seated as ${made.name} (${made.member_id}).`);
  deps.out("");
  deps.out(`  Messages URL: ${made.messages_url}`);
  deps.out(`  Key:          ${made.key}`);
  deps.out("");
  deps.out("The key is shown this once. Keep it out of source control and out of any build you give to someone else.");
  deps.out(`To end it: bellman program remove ${ask.room} ${made.member_id}`);
  return 0;
}
