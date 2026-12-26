// Time helpers for a pipeline that runs on local wall-clock slots
// (America/Sao_Paulo). Uses Intl only, so it follows the IANA database,
// including any DST rule, without a dependency.

export interface LocalTime {
  readonly hour: number;
  readonly minute: number;
}

export interface LocalDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;

export function parseHHMM(value: string): LocalTime {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m || m[1] === undefined || m[2] === undefined) {
    throw new Error(`invalid HH:MM time: ${JSON.stringify(value)}`);
  }
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) {
    throw new Error(`invalid HH:MM time: ${JSON.stringify(value)}`);
  }
  return { hour, minute };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

interface ZonedParts extends LocalDate {
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

export function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(instant)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  const get = (k: string): number => {
    const v = parts[k];
    if (v === undefined || Number.isNaN(v)) throw new Error(`Intl returned no ${k} for ${timeZone}`);
    return v;
  };
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

/** Offset of `timeZone` at `instant`, in ms (local minus UTC). */
function offsetMs(instant: Date, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The UTC instant of a local wall-clock time in `timeZone`. */
export function zonedToUtc(date: LocalDate, time: LocalTime, timeZone: string): Date {
  const guess = Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute);
  const first = guess - offsetMs(new Date(guess), timeZone);
  const second = guess - offsetMs(new Date(first), timeZone);
  return new Date(second);
}

export function localDate(instant: Date, timeZone: string): LocalDate {
  const p = zonedParts(instant, timeZone);
  return { year: p.year, month: p.month, day: p.day };
}

export function localDayKey(instant: Date, timeZone: string): string {
  const d = localDate(instant, timeZone);
  return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}

function addDays(date: LocalDate, days: number): LocalDate {
  const t = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

/** The latest slot instant at or before `at`, looking back up to 3 local days. */
export function latestSlotAtOrBefore(at: Date, slots: readonly LocalTime[], timeZone: string): Date {
  if (slots.length === 0) throw new Error('at least one slot is required');
  const today = localDate(at, timeZone);
  let best: Date | null = null;
  for (let back = 0; back <= 3; back++) {
    const day = addDays(today, -back);
    for (const s of slots) {
      const inst = zonedToUtc(day, s, timeZone);
      if (inst.getTime() <= at.getTime() && (best === null || inst.getTime() > best.getTime())) {
        best = inst;
      }
    }
    if (best !== null) return best;
  }
  throw new Error('no slot found in the last 3 days');
}

/** All slot instants in the half-open interval (from, to]. */
export function slotsBetween(from: Date, to: Date, slots: readonly LocalTime[], timeZone: string): Date[] {
  const out: Date[] = [];
  const start = localDate(new Date(from.getTime() - 24 * 60 * MINUTE_MS), timeZone);
  const days = Math.ceil((to.getTime() - from.getTime()) / (24 * 60 * MINUTE_MS)) + 2;
  for (let i = 0; i <= days; i++) {
    const day = addDays(start, i);
    for (const s of slots) {
      const inst = zonedToUtc(day, s, timeZone);
      if (inst.getTime() > from.getTime() && inst.getTime() <= to.getTime()) out.push(inst);
    }
  }
  return out.sort((a, b) => a.getTime() - b.getTime());
}

export function minutesBetween(earlier: Date, later: Date): number {
  return Math.round(((later.getTime() - earlier.getTime()) / MINUTE_MS) * 10) / 10;
}

export interface Clock {
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => new Date(),
  sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
};
