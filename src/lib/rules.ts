// The attendance, leave and payroll rules are applied on the server (server/src/services).
// The app only needs each office's timings to draw the screens; they come with the data.
import { fmtTime, fromMin, toMin } from './format';
import type { OfficeTimings } from '../types';

/** The last minute a first punch is still on time: the office start plus its grace time. HH:mm. */
export const onTimeUntil = (t: { startTime: string; graceMinutes?: number }) => fromMin(Math.min(toMin(t.startTime) + (t.graceMinutes ?? 0), 23 * 60 + 59));

/** Minutes, for the employee's day card. A first punch after the start minute (grace time included) is late. */
export const rulesOf = (t: OfficeTimings) => ({
  startMin: toMin(onTimeUntil(t)),
  fullDayMin: Math.round(t.fullDayHours * 60),
  halfDayMin: Math.round(t.halfDayHours * 60),
});

/** "9:00 AM", or "9:00 AM / 10:00 AM" when offices start at different times. */
export const startTimesText = (offices: { startTime: string }[]) =>
  [...new Set(offices.map(o => o.startTime))].sort().map(fmtTime).join(' / ') || fmtTime('09:00');
