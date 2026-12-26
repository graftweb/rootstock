import type { ChildProcess } from "node:child_process";
import { createServer } from "node:net";

/*
 * Ports for test workerd processes. Taken at random from 20000–32767, below the ephemeral ranges of Linux
 * (32768–60999) and macOS (49152–65535): a port that the system hands out for listen(0) or an outgoing connection
 * — which macOS does in order, so a parallel test file asking next gets the neighbour — is never one of them. Each
 * is checked free right before it is returned; two files can still race for the same port, which untilReady
 * catches.
 */
const LOW = 20000;
const HIGH = 32767;

function bindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

/** count consecutive free ports; the first is returned. */
export async function freePorts(count = 1): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const first = LOW + Math.floor(Math.random() * (HIGH - LOW - count + 2));
    let ok = true;
    for (let i = 0; i < count && ok; i++) ok = await bindable(first + i);
    if (ok) return first;
  }
  throw new Error("no free ports in " + LOW + "–" + HIGH);
}

/**
 * Wait until url answers 2xx. Fails when the child exits first: with its port taken, the answers would come from
 * another test's workerd.
 */
export async function untilReady(child: ChildProcess, url: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("workerd exited (" + (child.exitCode ?? child.signalCode) + ") before it answered on " + url);
    if (await fetch(url).then((r) => r.ok, () => false)) {
      if (child.exitCode === null && child.signalCode === null) return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("workerd did not answer on " + url);
}
