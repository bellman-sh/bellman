/**
 * Runs one command for `bellman work` (ADR 0056): to its end, or killed with everything it started when its time is up
 * or this process is told to stop. Agent-written code runs under these commands, so the credentials that would let it
 * act on Bellman or GitHub as the person are left out of its environment unless the caller is `trusted`.
 */
import { spawn } from "node:child_process";
import type { RunOptions, RunResult } from "./work.js";

/** Output kept per stream: the end of it, where a failure is. */
const KEEP = 4 * 1024 * 1024;

const SECRET = /^(BELLMAN_|GH_TOKEN$|GITHUB_TOKEN$|GH_ENTERPRISE_TOKEN$|GITHUB_ENTERPRISE_TOKEN$|NPM_TOKEN$|NODE_AUTH_TOKEN$)/;

export function commandEnv(env: NodeJS.ProcessEnv, trusted: boolean): NodeJS.ProcessEnv {
  return trusted ? env : Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET.test(name)));
}

const running = new Set<number>();

/** Kills a command's process group, which it leads. */
function killGroup(pid: number): void {
  try { process.kill(-pid, "SIGKILL"); } catch { /* gone already */ }
}

/** Ends every running command: a detached group outlives Ctrl-C otherwise. */
export function killRunning(): void {
  for (const pid of running) killGroup(pid);
}

export function runCommand(command: string, args: string[], options: RunOptions & { trusted?: boolean }): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: commandEnv(process.env, options.trusted === true), detached: true, stdio: "pipe" });
    const pid = child.pid;
    if (pid !== undefined) running.add(pid);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (d: string) => { stdout = (stdout + d).slice(-KEEP); });
    child.stderr.setEncoding("utf8").on("data", (d: string) => { stderr = (stderr + d).slice(-KEEP); });
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      if (pid !== undefined) killGroup(pid);
    }, options.timeoutMs);
    const end = (status: number | null) => {
      clearTimeout(timer);
      if (pid !== undefined) running.delete(pid);
      resolve({ status, stdout, stderr, timedOut });
    };
    // A command that ended may have left children holding its pipes: end them, so `close` comes.
    child.on("exit", () => { if (pid !== undefined) killGroup(pid); });
    child.on("close", (status) => end(status));
    child.on("error", (err) => { stderr += err.message; end(null); });
    // A command that never reads its input closes the pipe early.
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
  });
}
