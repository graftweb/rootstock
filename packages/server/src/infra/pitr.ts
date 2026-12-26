import { RootstockError } from "@graftweb/rootstock-protocol";
import { capture, type Result } from "./result.js";

/*
 * Point-in-time recovery of a SQLite Durable Object: Cloudflare keeps 30 days of history and
 * names points in it by bookmark. workerd hands out bookmarks but cannot restore to them.
 *
 * A restore takes effect when the object starts again: restore() schedules it and aborts the
 * object, so the caller's call may fail with the abort; the next call sees the restored state.
 */

const UNSUPPORTED = /point-in-time recovery|not implemented|not supported/i;

function unsupported(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  return UNSUPPORTED.test(message) ? new RootstockError("E_UNSUPPORTED", "this platform has no point-in-time recovery", { cause: message }) : error;
}

/** The current bookmark, or the one for a past time. */
export function bookmark(storage: DurableObjectStorage, at?: number): Promise<Result<string>> {
  return capture(async () => {
    try {
      return at === undefined ? await storage.getCurrentBookmark() : await storage.getBookmarkForTime(at);
    } catch (error) {
      throw unsupported(error);
    }
  });
}

export async function restore(ctx: DurableObjectState, to: string): Promise<Result<void>> {
  const scheduled = await capture(async () => {
    try {
      await ctx.storage.onNextSessionRestoreBookmark(to);
    } catch (error) {
      throw unsupported(error);
    }
  });
  if (scheduled.ok) ctx.abort("restoring a bookmark");
  return scheduled;
}
