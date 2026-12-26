import { RootstockError } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "./env.js";

/*
 * Operations that hold megabytes in the platform isolate's memory, which every tenant shares (a
 * package upload, a blob stream of unknown length on R2), run at most ROOTSTOCK_LARGE_OPS at a
 * time per isolate. The others wait their turn, first come first served, for at most
 * LARGE_OP_WAIT_MS, then fail with E_RATE_LIMITED.
 */

/** Large operations at a time per isolate, unless ROOTSTOCK_LARGE_OPS says otherwise. */
export const LARGE_OPS = 2;
/** How long a large operation waits for its turn. */
export const LARGE_OP_WAIT_MS = 30_000;

let running = 0;
const queue: { grant: () => void }[] = [];

let warned = false;

/** The limit for a ROOTSTOCK_LARGE_OPS value; an invalid one is logged once and the default used. */
export function largeOpLimit(value: string | undefined): number {
  if (value === undefined || value === "") return LARGE_OPS;
  const n = Number(value);
  if (Number.isInteger(n) && n >= 1) return n;
  if (!warned) console.error(JSON.stringify({ rootstock: "error", message: "ROOTSTOCK_LARGE_OPS must be an integer ≥ 1; using " + LARGE_OPS }));
  warned = true;
  return LARGE_OPS;
}

/** Run fn as a large operation: after the ones before it, never more than the limit at once. */
export async function largeOp<T>(env: Pick<PlatformEnv, "ROOTSTOCK_LARGE_OPS">, fn: () => Promise<T>): Promise<T> {
  await acquire(largeOpLimit(env.ROOTSTOCK_LARGE_OPS));
  try {
    return await fn();
  } finally {
    release();
  }
}

function acquire(limit: number): Promise<void> {
  if (running < limit && queue.length === 0) {
    running++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const entry = {
      grant: () => {
        clearTimeout(timer);
        resolve();
      },
    };
    const timer = setTimeout(() => {
      queue.splice(queue.indexOf(entry), 1);
      reject(new RootstockError("E_RATE_LIMITED", "the platform is busy with other large uploads; retry shortly", { limit: "large-ops", retryAfter: 5 }));
    }, LARGE_OP_WAIT_MS);
    queue.push(entry);
  });
}

/** A finished operation hands its turn to the next one waiting. */
function release(): void {
  const next = queue.shift();
  if (next) next.grant();
  else running--;
}
