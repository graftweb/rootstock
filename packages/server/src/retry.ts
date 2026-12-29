/*
 * One more try for a read from a Durable Object that failed for a transient reason. Cloudflare marks
 * such errors (the object was reset, a connection was lost) with `retryable`; an overloaded object is
 * not retried, since that would add to its load. Only reads are retried: a write may have happened.
 */

export function retryable(e: unknown): boolean {
  const x = e as { retryable?: unknown; overloaded?: unknown } | null;
  return typeof x === "object" && x !== null && x.retryable === true && x.overloaded !== true;
}

/** `read` once more when it failed for a transient reason; it should take a fresh stub each time, as a stub that threw may be broken. */
export async function retryRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    if (!retryable(e)) throw e;
    return read();
  }
}
