/*
 * Records written before 0.2.0 name some fields and error codes differently from the API; reads map them, so
 * stored data keeps working after an upgrade without rewriting it.
 */
import type { CanaryState, ErrorCode, Suspension, WebhookEvent } from "@graftweb/rootstock-protocol";

/** Error codes renamed in 0.2.0. */
const RENAMED_CODES: Record<string, ErrorCode> = { E_INVALID_REQUEST: "E_REQUEST_INVALID", E_QUOTA: "E_QUOTA_EXCEEDED" };

/** A stored error code under its current name. */
export function currentCode<T extends string | undefined>(code: T): T {
  return (code !== undefined && RENAMED_CODES[code] ? RENAMED_CODES[code] : code) as T;
}

/** A log or audit entry, strike or webhook event as stored: before 0.2.0 its time was `at`. */
export function withOccurredAt<T extends { occurredAt: number }>(record: T): T {
  const { at, ...rest } = record as T & { at?: number };
  return at === undefined || rest.occurredAt !== undefined ? record : ({ ...rest, occurredAt: at } as unknown as T);
}

/** A suspension as stored: before 0.2.0 its time was `since`. */
export function withSuspendedAt(suspension: Suspension): Suspension {
  const { since, ...rest } = suspension as Suspension & { since?: number };
  return since === undefined || rest.suspendedAt !== undefined ? suspension : { ...rest, suspendedAt: since };
}

/** A log entry as stored: also a request's calling app was `via`, and its code may be a renamed one. */
export function withLegacyEntry<T extends { occurredAt: number; type: string }>(entry: T): T {
  const { via, code, suspension, ...rest } = withOccurredAt(entry) as T & { via?: string; callerApp?: string; code?: string; suspension?: Suspension };
  return {
    ...rest,
    ...(via !== undefined && rest.type === "request" && rest.callerApp === undefined ? { callerApp: via } : via !== undefined ? { via } : {}),
    ...(code !== undefined ? { code: currentCode(code) } : {}),
    ...(suspension !== undefined ? { suspension: withSuspendedAt(suspension) } : {}),
  } as unknown as T;
}

/** A queued webhook call's event as stored. */
export function withLegacyEvent(event: WebhookEvent): WebhookEvent {
  const e = withOccurredAt(event);
  return e.type !== "usage.threshold" && e.suspension ? { ...e, suspension: withSuspendedAt(e.suspension) } : e;
}

/** A canary as stored: before 0.2.0 it had `minutes` and `deadline`. */
export function withLegacyCanary(stored: CanaryState): CanaryState {
  const { minutes, deadline, ...state } = stored as CanaryState & { minutes?: number; deadline?: number };
  return { ...state, durationMinutes: state.durationMinutes ?? minutes!, deadlineAt: state.deadlineAt ?? deadline! };
}
