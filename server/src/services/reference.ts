// Rows nearly every read needs and that change a few times a year: offices, holidays, calendar overrides
// and which months are locked. Read through here they come from memory (see lib/cache.ts); inside a
// transaction, or with caching off, each call asks the database exactly as before.
import type { Db } from '../db';
import { cacheable, cached } from '../lib/cache';
import type { Month } from '../lib/time';

/** Every office, in office-number order. */
export async function allOffices(db: Db) {
  const load = () => db.office.findMany({ orderBy: { number: 'asc' } });
  return cacheable(db) ? cached('offices', load) : load();
}
export async function officesById(db: Db, ids: string[]) {
  if (!cacheable(db)) return db.office.findMany({ where: { id: { in: ids } } });
  return (await allOffices(db)).filter(o => ids.includes(o.id));
}

/** Holidays and overrides of these offices between two dates (as stored: midnight UTC of the date). */
export async function calendarRows(db: Db, officeIds: string[], from: Date, to: Date) {
  if (!cacheable(db)) {
    const range = { gte: from, lte: to };
    const [holidays, overrides] = await Promise.all([
      db.holiday.findMany({ where: { officeId: { in: officeIds }, date: range } }),
      db.calendarOverride.findMany({ where: { officeId: { in: officeIds }, date: range } }),
    ]);
    return { holidays, overrides };
  }
  const all = await cached('calendar', async () => {
    const [holidays, overrides] = await Promise.all([db.holiday.findMany(), db.calendarOverride.findMany()]);
    return { holidays, overrides };
  });
  const lo = from.getTime(); const hi = to.getTime();
  const within = (r: { officeId: string; date: Date }) => officeIds.includes(r.officeId) && r.date.getTime() >= lo && r.date.getTime() <= hi;
  return { holidays: all.holidays.filter(within), overrides: all.overrides.filter(within) };
}

/**
 * Which of these office months are locked, for showing figures. A check before a write does not use this:
 * `isLocked` and `assertOpen` always ask the database.
 */
export async function lockedRuns(db: Db, officeIds: string[], months: Month[]): Promise<{ officeId: string; month: Month }[]> {
  const select = { officeId: true, month: true } as const;
  if (!cacheable(db)) return db.payrollRun.findMany({ where: { officeId: { in: officeIds }, month: { in: months }, status: 'locked' }, select });
  const all = await cached('locked', () => db.payrollRun.findMany({ where: { status: 'locked' }, select }));
  return all.filter(r => officeIds.includes(r.officeId) && months.includes(r.month));
}
