/*
 * The circuit breaker's policy. Strikes and suspensions live in the tenant's registry (registry.ts),
 * next to the active pointer, so a suspension reaches every isolate with the pointer.
 */
import { RootstockError, type StrikeKind } from "@graftweb/rootstock-protocol";

/**
 * When the circuit breaker suspends an app: strikes of one group within its window. Timeouts and
 * limit errors count together; restarts of the self-hosted process count on their own. 0 turns a
 * group off.
 */
export interface BreakerPolicy {
  strikes: number;
  windowMs: number;
  restarts: number;
  restartWindowMs: number;
}

/** The circuit breaker's default policy; ROOTSTOCK_BREAKER overrides parts of it. */
export const BREAKER: BreakerPolicy = { strikes: 10, windowMs: 5 * 60_000, restarts: 2, restartWindowMs: 60 * 60_000 };
export const STRIKE_KINDS: readonly StrikeKind[] = ["timeout", "limit", "restart"];

/** The policy for a ROOTSTOCK_BREAKER value; throws on an invalid one. */
export function breakerPolicy(value: string | undefined): BreakerPolicy {
  if (value === undefined || value.trim() === "") return BREAKER;
  let o: unknown;
  try {
    o = JSON.parse(value);
  } catch {
    throw new RootstockError("E_INTERNAL", "ROOTSTOCK_BREAKER is not JSON");
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) throw new RootstockError("E_INTERNAL", "ROOTSTOCK_BREAKER must be a JSON object");
  const fields = { strikes: "strikes", windowSeconds: "windowMs", restarts: "restarts", restartWindowSeconds: "restartWindowMs" } as const;
  const out = { ...BREAKER };
  for (const [key, v] of Object.entries(o)) {
    const field = Object.hasOwn(fields, key) ? fields[key as keyof typeof fields] : undefined;
    if (!field || typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new RootstockError("E_INTERNAL", "ROOTSTOCK_BREAKER." + key + " is not a known field with a number ≥ 0");
    out[field] = field.endsWith("Ms") ? v * 1000 : Math.floor(v);
  }
  return out;
}
