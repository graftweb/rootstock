import { RootstockError, type ErrorBody } from "@graftweb/rootstock-protocol";

/**
 * What crosses an RPC boundary inside infra (Durable Object → entrypoint → app). Errors travel
 * as data so their code, hint and detail survive on every platform.
 */
export type Result<T> = { ok: true; value: T } | { ok: false; error: ErrorBody["error"] };

export async function capture<T>(fn: () => T | Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error: toRootstockError(error).toBody().error };
  }
}

export function unwrap<T>(result: Result<T>): T {
  if (result.ok) return result.value;
  throw new RootstockError(result.error.code, result.error.message, result.error.detail);
}

export function toRootstockError(error: unknown): RootstockError {
  if (error instanceof RootstockError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new RootstockError("E_INTERNAL", message);
}
