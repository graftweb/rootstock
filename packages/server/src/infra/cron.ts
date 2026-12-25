import { RootstockError } from "@graftweb/rootstock-protocol";

/*
 * Five-field cron (minute hour day-of-month month day-of-week) in an IANA time zone.
 * Fields take *, lists, ranges, steps and names (jan–dec, sun–sat; 7 is also Sunday).
 * When both day fields are restricted, a day matches either (as in Vixie cron).
 */

export interface Cron {
  minutes: number[];
  hours: number[];
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  daysRestricted: boolean;
  weekdaysRestricted: boolean;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

export function parseCron(expression: string): Cron {
  const text = MACROS[expression.trim().toLowerCase()] ?? expression;
  const fields = text.trim().split(/\s+/);
  if (fields.length !== 5) throw invalid(expression, "a cron expression has five fields");
  const [minute, hour, day, month, weekday] = fields as [string, string, string, string, string];
  const weekdays = parseField(weekday, 0, 7, WEEKDAYS, expression);
  if (weekdays.delete(7)) weekdays.add(0);
  return {
    minutes: [...parseField(minute, 0, 59, undefined, expression)].sort((a, b) => a - b),
    hours: [...parseField(hour, 0, 23, undefined, expression)].sort((a, b) => a - b),
    days: parseField(day, 1, 31, undefined, expression),
    months: parseField(month, 1, 12, MONTHS, expression, 1),
    weekdays,
    daysRestricted: day !== "*" && day !== "?",
    weekdaysRestricted: weekday !== "*" && weekday !== "?",
  };
}

function parseField(field: string, min: number, max: number, names: string[] | undefined, expression: string, nameBase = 0): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const [range, stepText] = part.split("/") as [string, string | undefined];
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw invalid(expression, `bad step in "${part}"`);
    let from: number;
    let to: number;
    if (range === "*" || range === "?") {
      from = min;
      to = max;
    } else {
      const [a, b] = range.split("-") as [string, string | undefined];
      from = value(a, names, nameBase, expression);
      to = b === undefined ? (stepText === undefined ? from : max) : value(b, names, nameBase, expression);
    }
    if (from < min || to > max || from > to) throw invalid(expression, `"${part}" is outside ${min}–${max}`);
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return values;
}

function value(text: string, names: string[] | undefined, base: number, expression: string): number {
  const index = names?.indexOf(text.toLowerCase()) ?? -1;
  if (index >= 0) return index + base;
  if (!/^\d+$/.test(text)) throw invalid(expression, `"${text}" is not a number`);
  return Number(text);
}

function invalid(expression: string, reason: string): RootstockError {
  return new RootstockError("E_MANIFEST_INVALID", `invalid cron "${expression}": ${reason}`, { cron: expression });
}

export function checkTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new RootstockError("E_MANIFEST_INVALID", `unknown time zone "${timeZone}"`, { timezone: timeZone });
  }
}

interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function wallTime(epochMs: number, timeZone: string): Wall {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    formatters.set(timeZone, format);
  }
  const parts: Record<string, number> = {};
  for (const p of format.formatToParts(new Date(epochMs))) if (p.type !== "literal") parts[p.type] = Number(p.value);
  return { year: parts.year!, month: parts.month!, day: parts.day!, hour: parts.hour! % 24, minute: parts.minute! };
}

/** The instant a wall-clock time in `timeZone` falls on; undefined when it does not exist (a DST gap). */
function instant(wall: Wall, timeZone: string): number | undefined {
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  // Two passes settle the offset; the earlier candidate wins when the wall time repeats.
  const candidates: number[] = [];
  for (const probe of [guess - 14 * 3_600_000, guess, guess + 14 * 3_600_000]) {
    const w = wallTime(probe, timeZone);
    const offset = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) - Math.floor(probe / 60_000) * 60_000;
    const t = guess - offset;
    const back = wallTime(t, timeZone);
    if (back.year === wall.year && back.month === wall.month && back.day === wall.day && back.hour === wall.hour && back.minute === wall.minute) {
      candidates.push(t);
    }
  }
  return candidates.length === 0 ? undefined : Math.min(...candidates);
}

/** The first matching instant strictly after `afterMs`, searching up to five years; undefined if none. */
export function nextRun(cron: Cron, timeZone: string, afterMs: number): number | undefined {
  const start = wallTime(afterMs, timeZone);
  const startDay = Date.UTC(start.year, start.month - 1, start.day);
  for (let d = 0; d < 366 * 5; d++) {
    const date = new Date(startDay + d * 86_400_000);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    if (!cron.months.has(month) || !dayMatches(cron, day, date.getUTCDay())) continue;
    for (const hour of cron.hours) {
      if (d === 0 && hour < start.hour) continue;
      for (const minute of cron.minutes) {
        if (d === 0 && hour === start.hour && minute < start.minute) continue;
        const t = instant({ year, month, day, hour, minute }, timeZone);
        if (t !== undefined && t > afterMs) return t;
      }
    }
  }
  return undefined;
}

function dayMatches(cron: Cron, day: number, weekday: number): boolean {
  if (cron.daysRestricted && cron.weekdaysRestricted) return cron.days.has(day) || cron.weekdays.has(weekday);
  return cron.days.has(day) && cron.weekdays.has(weekday);
}
