/*
 * Records written before 0.2.0 name some fields differently from the API; reads map them, so stored data
 * keeps working after an upgrade without rewriting it.
 */

/** A log or audit entry, strike or webhook event as stored: before 0.2.0 its time was `at`. */
export function withOccurredAt<T extends { occurredAt: number }>(record: T): T {
  const { at, ...rest } = record as T & { at?: number };
  return at === undefined || rest.occurredAt !== undefined ? record : ({ ...rest, occurredAt: at } as unknown as T);
}

/** A log entry as stored: before 0.2.0 its time was `at`, and a request's calling app `via`. */
export function withLegacyEntry<T extends { occurredAt: number; type: string }>(entry: T): T {
  const e = withOccurredAt(entry) as T & { via?: string; callerApp?: string };
  if (e.type !== "request" || e.via === undefined) return e;
  const { via, ...rest } = e;
  return { ...rest, callerApp: rest.callerApp ?? via } as unknown as T;
}
