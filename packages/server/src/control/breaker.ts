/*
 * The circuit breaker's policy. Strikes and suspensions live in the tenant's registry (registry.ts),
 * next to the active pointer, so a suspension reaches every isolate with the pointer.
 */
import { RootstockError, type StrikeKind } from "@graftweb/rootstock-protocol";

/**
 * When the circuit breaker suspends an app: strikes of one group within its window. Timeouts and
 * limit errors count together, at most perCaller of them from each caller; restarts of the
 * self-hosted process count on their own. 0 turns a group off (perCaller 0: no cap).
 *
 * A suspension lasts the cooldown of its level (the last one repeats), then probes run: the next
 * invocations, up to probes of them. A strike in a probe suspends the app again one level up; when
 * probes of them pass, it is resumed. No cooldowns, or probes 0: it stays suspended until it is
 * redeployed or resumed.
 */
export interface BreakerPolicy {
  strikes: number;
  windowMs: number;
  perCaller: number;
  restarts: number;
  restartWindowMs: number;
  cooldownsMs: number[];
  probes: number;
}

/** The circuit breaker's default policy; ROOTSTOCK_BREAKER overrides parts of it. */
export const BREAKER: BreakerPolicy = {
  strikes: 10,
  windowMs: 5 * 60_000,
  perCaller: 3,
  restarts: 2,
  restartWindowMs: 60 * 60_000,
  cooldownsMs: [5 * 60_000, 15 * 60_000, 60 * 60_000],
  probes: 3,
};
export const STRIKE_KINDS: readonly StrikeKind[] = ["timeout", "limit", "restart"];
/** Most cooldown levels a policy may list. */
const MAX_COOLDOWNS = 10;

/** The cooldown of a suspension at this level (1 the first time). */
export function cooldownMs(policy: BreakerPolicy, level: number): number | undefined {
  const list = policy.cooldownsMs;
  return list.length ? list[Math.min(level, list.length) - 1] : undefined;
}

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
  const fields = { strikes: "strikes", windowSeconds: "windowMs", perCaller: "perCaller", restarts: "restarts", restartWindowSeconds: "restartWindowMs", probes: "probes" } as const;
  const out = { ...BREAKER };
  const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  for (const [key, v] of Object.entries(o)) {
    if (key === "cooldownSeconds") {
      if (!Array.isArray(v) || v.length > MAX_COOLDOWNS || !v.every((s) => number(s) && s > 0)) throw new RootstockError("E_INTERNAL", "ROOTSTOCK_BREAKER.cooldownSeconds must be a list of at most " + MAX_COOLDOWNS + " numbers > 0");
      out.cooldownsMs = v.map((s: number) => s * 1000);
      continue;
    }
    const field = Object.hasOwn(fields, key) ? fields[key as keyof typeof fields] : undefined;
    if (!field || !number(v)) throw new RootstockError("E_INTERNAL", "ROOTSTOCK_BREAKER." + key + " is not a known field with a number ≥ 0");
    out[field] = field.endsWith("Ms") ? (v as number) * 1000 : Math.floor(v as number);
  }
  return out;
}
