/*
 * workerd processes must not outlive the rootstock command that started them: an orphaned workerd keeps its
 * port and its data directory, and the next serve cannot start. On a normal exit the command kills them itself.
 * For a command that is killed outright (SIGKILL, a test runner tearing down its worker), a small reaper process
 * holds a pipe from the command and, when the pipe closes, kills the processes the command registered.
 */
import { spawn, type ChildProcess } from "node:child_process";

// The reaper: "+<pid>" adds a process, "-<pid>" forgets one that exited; at the end of its input it kills the rest.
const REAPER = `
const pids = new Set();
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\\n");
  buffer = lines.pop();
  for (const line of lines) {
    const pid = Number(line.slice(1));
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (line[0] === "+") pids.add(pid);
    else pids.delete(pid);
  }
});
process.stdin.on("close", () => {
  for (const pid of pids) {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
  process.exit(0);
});
`;

let reaper: ChildProcess | undefined;
const live = new Set<ChildProcess>();

function send(line: string): void {
  if (!reaper) {
    // Detached, so that a signal to the command's process group leaves it to do its work.
    reaper = spawn(process.execPath, ["-e", REAPER], { stdio: ["pipe", "ignore", "ignore"], detached: true });
    reaper.unref();
    (reaper.stdin as unknown as { unref?: () => void }).unref?.();
    reaper.stdin!.on("error", () => {});
    process.once("exit", () => {
      for (const child of live) child.kill("SIGKILL");
    });
  }
  reaper.stdin!.write(line + "\n");
}

/** Kill this process when the command exits, or is killed. */
export function reap(child: ChildProcess): void {
  if (child.pid === undefined) return;
  const pid = child.pid;
  live.add(child);
  send("+" + pid);
  child.once("exit", () => {
    live.delete(child);
    send("-" + pid);
  });
}
